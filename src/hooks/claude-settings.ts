/**
 * Manages the Claude Code settings.json hooks project-brain installs.
 *
 * Two independent concerns live here:
 *   - the PROJECT-level context hook (`init`): UserPromptSubmit runs
 *     `project-brain search --stdin` so project context is injected per prompt.
 *   - the GLOBAL routing hooks (`setup`): SessionStart injects the routing
 *     rules once per session, and — only when asked — PreToolUse blocks a
 *     sub-agent spawn that names no model.
 */

import { BUILD_TURN_ALLOW_RULE } from "./build-turn.js";
import { hookCommand, isBareForm, type HookCommandOptions } from "./hook-command.js";

const HOOK_COMMAND = "project-brain search --stdin";

const HOOK_COMMAND_ENTRY = {
  type: "command",
  command: hookCommand(HOOK_COMMAND),
  // Measured baseline is ~4-4.1s per invocation (the internal 4000ms
  // safety race in commands/search.ts execute() + process exit overhead)
  // even with a warm Ollama — 8s left too little margin under real-world
  // hook-spawn overhead and concurrent-invocation contention.
  timeout: 15,
  statusMessage: "project-brain: injecting context",
} as const;

// Claude Code schema: each UserPromptSubmit array item is a matcher group with
// a REQUIRED `hooks` array of command entries — NOT a bare command entry.
const HOOK_GROUP = { hooks: [HOOK_COMMAND_ENTRY] } as const;

/** True if a matcher group contains a project-brain search command entry. */
function groupHasContextHook(group: Record<string, unknown>): boolean {
  const inner = Array.isArray(group.hooks) ? (group.hooks as Array<Record<string, unknown>>) : [];
  return inner.some(
    (h) => typeof h.command === "string" && h.command.includes("project-brain search")
  );
}

/**
 * Pure function: takes existing parsed settings (or null for fresh) and
 * returns a new settings object with the UserPromptSubmit hook ensured.
 *
 * Idempotent: if any UserPromptSubmit group already contains a command hook
 * referencing "project-brain search", it is not duplicated.
 *
 * All other keys (permissions, hooks for other events, etc.) are preserved.
 */
export function upsertContextHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  // Deep-clone hooks to avoid mutating the input
  const existingHooks = (base.hooks as Record<string, unknown> | undefined) ?? {};
  const hooks: Record<string, unknown> = { ...existingHooks };

  // Get current UserPromptSubmit matcher groups (ensure it's an array)
  const current: Array<Record<string, unknown>> = Array.isArray(hooks.UserPromptSubmit)
    ? (hooks.UserPromptSubmit as Array<Record<string, unknown>>)
    : [];

  // Idempotency check: skip if any group already has the context hook
  const alreadyInstalled = current.some(groupHasContextHook);

  hooks.UserPromptSubmit = alreadyInstalled ? current : [...current, HOOK_GROUP];
  refreshBareCommands(hooks);

  return { ...base, hooks };
}

const ROUTING_REMINDER_COMMAND = "project-brain routing-rules";
const ROUTING_GUARD_COMMAND = "project-brain routing-guard";

/**
 * Tool names that spawn a sub-agent.
 *
 * Both spellings on purpose: the tool is `Task` in older builds and `Agent` in
 * current ones, and a matcher that only knows one silently never fires on the
 * other — the worst failure mode a guard can have.
 */
const SPAWN_TOOL_MATCHER = "Task|Agent";

/** True if a matcher group contains a command entry mentioning `needle`. */
function groupHasCommand(group: Record<string, unknown>, needle: string): boolean {
  const inner = Array.isArray(group.hooks) ? (group.hooks as Array<Record<string, unknown>>) : [];
  return inner.some((h) => typeof h.command === "string" && h.command.includes(needle));
}

function addGroup(
  hooks: Record<string, unknown>,
  event: string,
  needle: string,
  group: object
): void {
  refreshBareCommands(hooks);
  const current: Array<Record<string, unknown>> = Array.isArray(hooks[event])
    ? (hooks[event] as Array<Record<string, unknown>>)
    : [];

  hooks[event] = current.some((g) => groupHasCommand(g, needle)) ? current : [...current, group];
}

/**
 * Drop every matcher group for `event` whose command list mentions one of
 * `needles`, and delete the event key entirely when nothing is left.
 *
 * A group is removed whole rather than filtered entry by entry because
 * `addGroup` only ever adds groups it built itself, one command each — so a
 * group carrying one of our commands has nothing of the user's in it. A group
 * we did not write survives untouched, which is what keeps another tool's
 * SessionStart hook alive next to ours.
 */
function dropGroups(hooks: Record<string, unknown>, event: string, needles: string[]): void {
  const current: Array<Record<string, unknown>> = Array.isArray(hooks[event])
    ? (hooks[event] as Array<Record<string, unknown>>)
    : [];

  const kept = current.filter((g) => !needles.some((n) => groupHasCommand(g, n)));
  if (kept.length === 0) delete hooks[event];
  else hooks[event] = kept;
}

/**
 * Ensure the model-routing hooks exist in a parsed settings object.
 *
 * SessionStart carries the reminder because it is one of the few events that
 * accept `additionalContext`, and it fires once per session rather than once
 * per prompt. PreToolUse carries enforcement, and only when `strict` — it
 * blocks a real tool call, and inheriting the session model is a legitimate
 * choice, so it is never the default.
 *
 * Idempotent and non-mutating: all other keys and every other event's hooks
 * survive untouched, and running it twice adds nothing.
 */
export function upsertRoutingHooks(
  existing: object | null,
  options: { strict: boolean }
): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  addGroup(hooks, "SessionStart", ROUTING_REMINDER_COMMAND, {
    hooks: [
      {
        type: "command",
        command: installedHookCommand(ROUTING_REMINDER_COMMAND),
        timeout: 5,
        statusMessage: "project-brain: model-routing rules",
      },
    ],
  });

  if (options.strict) {
    addGroup(hooks, "PreToolUse", ROUTING_GUARD_COMMAND, {
      matcher: SPAWN_TOOL_MATCHER,
      hooks: [
        {
          type: "command",
          command: installedHookCommand(ROUTING_GUARD_COMMAND),
          timeout: 5,
          statusMessage: "project-brain: checking delegation tier",
        },
      ],
    });
  }

  return { ...base, hooks };
}

const WORKTREE_SESSION_COMMAND = "project-brain worktree-hook session";
const WORKTREE_CLEANUP_COMMAND = "project-brain worktree-hook cleanup";
const WORKTREE_GUARD_COMMAND = "project-brain worktree-guard";
const SESSION_TITLE_NOTICE_COMMAND = "project-brain session-title notice";
const SESSION_TITLE_APPLY_COMMAND = "project-brain session-title apply";

/**
 * Ensure the worktree hooks exist in a parsed settings object.
 *
 * Two events, because one of them is not enough. `WorktreeRemove` is the honest signal
 * and fires the moment a worktree goes, but Claude Code skips hooks entirely on
 * non-interactive runs — exactly the runs a delegated agent makes. So `SessionStart`
 * reconciles as well: it asks git which worktrees are still live and reclaims whatever
 * the removal event never reported. The same reason mcp-port-registry reconciles its
 * leases instead of trusting release alone.
 *
 * `strict` adds a PreToolUse guard that blocks a sub-agent spawn from the main checkout
 * until its description says whether the task needs a worktree. Opt-in for
 * {@link upsertRoutingHooks}' reason: it blocks a real tool call, and one extra turn on
 * every delegation is a cost only its owner can agree to.
 *
 * Idempotent and non-mutating, like {@link upsertRoutingHooks}.
 */
export function upsertWorktreeHooks(
  existing: object | null,
  options: { strict: boolean } = { strict: false }
): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  addGroup(hooks, "SessionStart", WORKTREE_SESSION_COMMAND, {
    hooks: [
      {
        type: "command",
        command: installedHookCommand(WORKTREE_SESSION_COMMAND),
        timeout: 10,
        statusMessage: "project-brain: worktree identity",
      },
    ],
  });

  addGroup(hooks, "WorktreeRemove", WORKTREE_CLEANUP_COMMAND, {
    hooks: [
      {
        type: "command",
        command: installedHookCommand(WORKTREE_CLEANUP_COMMAND),
        timeout: 15,
        statusMessage: "project-brain: reclaim worktree index",
      },
    ],
  });

  if (options.strict) {
    addGroup(hooks, "PreToolUse", WORKTREE_GUARD_COMMAND, {
      matcher: SPAWN_TOOL_MATCHER,
      hooks: [
        {
          type: "command",
          command: installedHookCommand(WORKTREE_GUARD_COMMAND),
          timeout: 10,
        },
      ],
    });
  }

  return { ...base, hooks };
}

/**
 * Remove the model-routing hooks from a parsed settings object.
 *
 * The inverse of {@link upsertRoutingHooks}, and deliberately narrow: it names
 * only the two routing commands, so the worktree hooks and the project-level
 * context hook survive even though all three share `SessionStart`.
 *
 * Pure, non-mutating and idempotent, like its counterpart.
 */
export function removeRoutingHooks(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  dropGroups(hooks, "SessionStart", [ROUTING_REMINDER_COMMAND]);
  dropGroups(hooks, "PreToolUse", [ROUTING_GUARD_COMMAND]);

  return { ...base, hooks };
}

/**
 * Add the session-title hook to a parsed settings object.
 *
 * `Stop` rather than `SessionStart`, because a session has no subject worth naming until
 * it has run for a while, and the name has to keep up when the subject moves. The hook
 * itself is silent whenever the agent has not written a name, so the cost of firing on
 * every turn is one file that is usually absent.
 *
 * Pure, non-mutating and idempotent, like its siblings.
 */
export function upsertSessionTitleHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  addGroup(hooks, "SessionStart", SESSION_TITLE_NOTICE_COMMAND, {
    hooks: [
      {
        type: "command",
        command: installedHookCommand(SESSION_TITLE_NOTICE_COMMAND),
        timeout: 5,
        statusMessage: "project-brain: session naming rule",
      },
    ],
  });

  addGroup(hooks, "Stop", SESSION_TITLE_APPLY_COMMAND, {
    hooks: [
      {
        type: "command",
        command: installedHookCommand(SESSION_TITLE_APPLY_COMMAND),
        timeout: 5,
        statusMessage: "project-brain: session title",
      },
    ],
  });

  return { ...base, hooks };
}

/**
 * Remove the session-title hook from a parsed settings object.
 *
 * The inverse of {@link upsertSessionTitleHook}, narrow for
 * {@link removeRoutingHooks}' reason.
 */
export function removeSessionTitleHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  dropGroups(hooks, "SessionStart", [SESSION_TITLE_NOTICE_COMMAND]);
  dropGroups(hooks, "Stop", [SESSION_TITLE_APPLY_COMMAND]);

  return { ...base, hooks };
}

const WORKTREE_SWEEP_COMMAND = "project-brain worktree sweep --yes --quiet";

/**
 * Sweep finished worktrees when a session ends.
 *
 * `SessionEnd` is a documented Claude Code event (it fires once as a session terminates).
 * The session that is ending usually still has the worktree as its cwd, so it is skipped
 * by the same in-use check as any other process; what gets removed is the work of EARLIER
 * sessions, which is what makes a leftover finally disappear. The command exits 0 on any
 * error and prints only when it removed something.
 */
export function upsertWorktreeSweepHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  addGroup(hooks, "SessionEnd", WORKTREE_SWEEP_COMMAND, {
    hooks: [{ type: "command", command: installedHookCommand(WORKTREE_SWEEP_COMMAND), timeout: 20 }],
  });

  return { ...base, hooks };
}

/** The inverse of {@link upsertWorktreeSweepHook}, narrow for {@link removeRoutingHooks}' reason. */
export function removeWorktreeSweepHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  dropGroups(hooks, "SessionEnd", [WORKTREE_SWEEP_COMMAND]);

  return { ...base, hooks };
}

const MAINTAIN_COMMAND = "project-brain maintain --quiet --background";

/**
 * Run housekeeping when a session ends: reclaim dead worktree indexes and compact
 * big idle ones, so disk does not depend on anyone remembering a command.
 *
 * `SessionEnd` because that is when this session's own readers go away. `--background`
 * makes the hook return at once: the real work is a detached process, so a slow
 * compaction can never hold up the host. The 5 s timeout only covers spawning it.
 */
export function upsertMaintenanceHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  addGroup(hooks, "SessionEnd", MAINTAIN_COMMAND, {
    hooks: [{ type: "command", command: installedHookCommand(MAINTAIN_COMMAND), timeout: 5 }],
  });

  return { ...base, hooks };
}

/** The inverse of {@link upsertMaintenanceHook}, narrow for {@link removeRoutingHooks}' reason. */
export function removeMaintenanceHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  dropGroups(hooks, "SessionEnd", [MAINTAIN_COMMAND]);

  return { ...base, hooks };
}

export const PROFILE_SYNC_COMMAND = "project-brain profile sync --hook";

export function upsertProfileSyncHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };
  addGroup(hooks, "SessionStart", PROFILE_SYNC_COMMAND, {
    hooks: [{ type: "command", command: installedHookCommand(PROFILE_SYNC_COMMAND), timeout: 10 }],
  });
  return { ...base, hooks };
}

export function removeProfileSyncHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };
  dropGroups(hooks, "SessionStart", [PROFILE_SYNC_COMMAND]);
  return { ...base, hooks };
}

/**
 * Remove the worktree hooks from a parsed settings object.
 *
 * The inverse of {@link upsertWorktreeHooks}, narrow for
 * {@link removeRoutingHooks}' reason.
 */
export function removeWorktreeHooks(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  dropGroups(hooks, "SessionStart", [WORKTREE_SESSION_COMMAND]);
  dropGroups(hooks, "WorktreeRemove", [WORKTREE_CLEANUP_COMMAND]);
  dropGroups(hooks, "PreToolUse", [WORKTREE_GUARD_COMMAND]);

  return { ...base, hooks };
}

const ARCH_GUARD_COMMAND = "project-brain arch-guard";

/** The tools that write a file. Every one is listed: a matcher missing one is a guard with a hole in it. */
const EDIT_TOOL_MATCHER = "Edit|Write|MultiEdit";

/**
 * Add the architecture guard to a parsed settings object.
 *
 * PreToolUse on the edit tools, because the point is to stop the edit rather than report
 * it afterwards. The timeout leaves room for the Jev call the guard may make when a
 * TypeSafe token exists; the deterministic layer alone finishes in well under a second.
 *
 * Pure, non-mutating and idempotent, like its siblings.
 */
export function upsertArchGuardHooks(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  addGroup(hooks, "PreToolUse", ARCH_GUARD_COMMAND, {
    matcher: EDIT_TOOL_MATCHER,
    hooks: [
      {
        type: "command",
        command: installedHookCommand(ARCH_GUARD_COMMAND),
        timeout: 5,
        statusMessage: "project-brain: checking architecture boundaries",
      },
    ],
  });

  return { ...base, hooks };
}

/**
 * Remove the architecture guard from a parsed settings object.
 *
 * The inverse of {@link upsertArchGuardHooks}, narrow for {@link removeRoutingHooks}'
 * reason: the routing and worktree guards share `PreToolUse` and must survive.
 */
export function removeArchGuardHooks(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  dropGroups(hooks, "PreToolUse", [ARCH_GUARD_COMMAND]);

  return { ...base, hooks };
}

const STYLE_GUARD_COMMAND = "project-brain style-guard";

function withHooks(existing: object | null, change: (hooks: Record<string, unknown>) => void): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };
  change(hooks);
  return { ...base, hooks };
}

export function upsertStyleGuardHooks(existing: object | null): object {
  return withHooks(existing, (hooks) =>
    addGroup(hooks, "PreToolUse", STYLE_GUARD_COMMAND, {
      matcher: EDIT_TOOL_MATCHER,
      hooks: [
        {
          type: "command",
          command: installedHookCommand(STYLE_GUARD_COMMAND),
          timeout: 5,
          statusMessage: "project-brain: loading coding rules",
        },
      ],
    })
  );
}

export function removeStyleGuardHooks(existing: object | null): object {
  return withHooks(existing, (hooks) => dropGroups(hooks, "PreToolUse", [STYLE_GUARD_COMMAND]));
}

const SKILL_GATE_COMMAND = "project-brain skill-gate";

const skillGateHook = (extra: object = {}) => ({
  type: "command",
  command: installedHookCommand(SKILL_GATE_COMMAND),
  timeout: 5,
  ...extra,
});

export function upsertSkillGateHooks(existing: object | null): object {
  return withHooks(existing, (hooks) => {
    dropGroups(hooks, "PreToolUse", [SKILL_GATE_COMMAND]);
    const current = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
    hooks.PreToolUse = [
      ...current,
      { matcher: `Skill|${EDIT_TOOL_MATCHER}|${SPAWN_TOOL_MATCHER}`, hooks: [skillGateHook()] },
      { matcher: "Bash", hooks: [skillGateHook({ if: "Bash(git *)" })] },
    ];
  });
}

export function removeSkillGateHooks(existing: object | null): object {
  return withHooks(existing, (hooks) => dropGroups(hooks, "PreToolUse", [SKILL_GATE_COMMAND]));
}

const BROWSER_ROUTE_COMMAND = "project-brain browser-route";

/** Every tool of the chrome-devtools MCP server, and nothing else. */
const BROWSER_TOOL_MATCHER = "mcp__chrome-devtools__.*";

/**
 * Add the browser-route notice to a parsed settings object.
 *
 * PreToolUse on the chrome-devtools tools only, so every other tool call never spawns it.
 * Pure, non-mutating and idempotent, like its siblings.
 */
export function upsertBrowserRouteHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  addGroup(hooks, "PreToolUse", BROWSER_ROUTE_COMMAND, {
    matcher: BROWSER_TOOL_MATCHER,
    hooks: [{ type: "command", command: installedHookCommand(BROWSER_ROUTE_COMMAND), timeout: 5 }],
  });

  return { ...base, hooks };
}

/** The inverse of {@link upsertBrowserRouteHook}, narrow for {@link removeRoutingHooks}' reason. */
export function removeBrowserRouteHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  dropGroups(hooks, "PreToolUse", [BROWSER_ROUTE_COMMAND]);

  return { ...base, hooks };
}

const BUILD_TURN_HOOK_COMMAND = "project-brain build-turn-hook";
function withAllowRule(base: Record<string, unknown>, rule: string, present: boolean): Record<string, unknown> {
  const { permissions, ...rest } = base;
  const current: Record<string, unknown> =
    typeof permissions === "object" && permissions !== null && !Array.isArray(permissions) ? { ...(permissions as Record<string, unknown>) } : {};
  const kept = (Array.isArray(current.allow) ? (current.allow as unknown[]) : []).filter((r) => r !== rule);
  const allow = present ? [...kept, rule] : kept;
  delete current.allow;
  const next = allow.length > 0 ? { ...current, allow } : current;
  return Object.keys(next).length > 0 ? { ...rest, permissions: next } : rest;
}

export function upsertBuildTurnHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  addGroup(hooks, "PreToolUse", BUILD_TURN_HOOK_COMMAND, {
    matcher: "Bash",
    hooks: [{ type: "command", command: installedHookCommand(BUILD_TURN_HOOK_COMMAND), timeout: 5 }],
  });

  return { ...withAllowRule(base, BUILD_TURN_ALLOW_RULE, true), hooks };
}

export function removeBuildTurnHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  dropGroups(hooks, "PreToolUse", [BUILD_TURN_HOOK_COMMAND]);

  return { ...withAllowRule(base, BUILD_TURN_ALLOW_RULE, false), hooks };
}

const SCOPED_TESTS_COMMAND = "project-brain scoped-tests";

export function upsertScopedTestsHook(existing: object | null): object {
  return withHooks(existing, (hooks) =>
    addGroup(hooks, "PreToolUse", SCOPED_TESTS_COMMAND, {
      matcher: "Bash",
      hooks: [{ type: "command", command: installedHookCommand(SCOPED_TESTS_COMMAND), timeout: 5 }],
    })
  );
}

export function removeScopedTestsHook(existing: object | null): object {
  return withHooks(existing, (hooks) => dropGroups(hooks, "PreToolUse", [SCOPED_TESTS_COMMAND]));
}

const COMMIT_CHECK_COMMAND = "project-brain commit-check";

/**
 * Add the commit pre-filter to a parsed settings object.
 *
 * PreToolUse on Bash, gated by `if: "Bash(git *)"` so Claude Code does not spawn a process
 * (~60-80 ms) for every shell command just to exit 0. The gate is deliberately broad: a narrower
 * `git commit *` would miss `git -C x commit`. It is only a cheap pre-filter; the hook's own
 * command parsing stays the authoritative check.
 *
 * An entry installed before the gate existed is upgraded in place, since `addGroup` alone would
 * keep it. Pure, non-mutating and idempotent, like its siblings.
 */
export function upsertCommitCheckHooks(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  const group = {
    matcher: "Bash",
    hooks: [
      {
        type: "command",
        command: installedHookCommand(COMMIT_CHECK_COMMAND),
        if: "Bash(git *)",
        timeout: 5,
        statusMessage: "project-brain: pre-commit check",
      },
    ],
  };
  const current: Array<Record<string, unknown>> = Array.isArray(hooks.PreToolUse)
    ? (hooks.PreToolUse as Array<Record<string, unknown>>)
    : [];
  hooks.PreToolUse = current.some((g) => groupHasCommand(g, COMMIT_CHECK_COMMAND))
    ? current.map((g) => (groupHasCommand(g, COMMIT_CHECK_COMMAND) ? group : g))
    : [...current, group];

  return { ...base, hooks };
}

/**
 * Remove the commit pre-filter from a parsed settings object.
 *
 * The inverse of {@link upsertCommitCheckHooks}, narrow for {@link removeRoutingHooks}' reason.
 */
export function removeCommitCheckHooks(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  dropGroups(hooks, "PreToolUse", [COMMIT_CHECK_COMMAND]);

  return { ...base, hooks };
}

const REPORT_CONTRACT_COMMAND = "project-brain report-contract";

/**
 * Add the hook that appends the report contract to every delegation prompt.
 *
 * Opt-in, unlike the routing reminder: it rewrites a tool call's input that the
 * session wrote, which is a change only its owner can agree to.
 *
 * Pure, non-mutating and idempotent, like its siblings.
 */
export function upsertReportContractHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  addGroup(hooks, "PreToolUse", REPORT_CONTRACT_COMMAND, {
    matcher: SPAWN_TOOL_MATCHER,
    hooks: [{ type: "command", command: installedHookCommand(REPORT_CONTRACT_COMMAND), timeout: 5 }],
  });

  return { ...base, hooks };
}

/** The inverse of {@link upsertReportContractHook}, narrow for {@link removeRoutingHooks}' reason. */
export function removeReportContractHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  dropGroups(hooks, "PreToolUse", [REPORT_CONTRACT_COMMAND]);

  return { ...base, hooks };
}

const JEV_ENV_COMMAND = "project-brain jev-env";

/**
 * Add the SessionStart hook that exports the stored TypeSafe token to the session.
 *
 * Pure, non-mutating and idempotent, like its siblings.
 */
export function upsertJevEnvHooks(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  addGroup(hooks, "SessionStart", JEV_ENV_COMMAND, {
    hooks: [
      {
        type: "command",
        command: installedHookCommand(JEV_ENV_COMMAND),
        timeout: 5,
        statusMessage: "project-brain: exporting TypeSafe token",
      },
    ],
  });

  return { ...base, hooks };
}

/**
 * Remove the token-export hook from a parsed settings object.
 *
 * The inverse of {@link upsertJevEnvHooks}, narrow for {@link removeRoutingHooks}'
 * reason: other SessionStart hooks must survive.
 */
export function removeJevEnvHooks(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  dropGroups(hooks, "SessionStart", [JEV_ENV_COMMAND]);

  return { ...base, hooks };
}

/** What identifies the hook in settings.json, whichever form of the command is installed. */
export const SUGGEST_COMMAND = "project-brain suggest --stdin";

const INSTALLED_COMMANDS = [
  HOOK_COMMAND,
  ROUTING_REMINDER_COMMAND,
  ROUTING_GUARD_COMMAND,
  WORKTREE_SESSION_COMMAND,
  WORKTREE_CLEANUP_COMMAND,
  WORKTREE_GUARD_COMMAND,
  SESSION_TITLE_NOTICE_COMMAND,
  SESSION_TITLE_APPLY_COMMAND,
  WORKTREE_SWEEP_COMMAND,
  MAINTAIN_COMMAND,
  PROFILE_SYNC_COMMAND,
  ARCH_GUARD_COMMAND,
  STYLE_GUARD_COMMAND,
  SKILL_GATE_COMMAND,
  BROWSER_ROUTE_COMMAND,
  BUILD_TURN_HOOK_COMMAND,
  SCOPED_TESTS_COMMAND,
  COMMIT_CHECK_COMMAND,
  REPORT_CONTRACT_COMMAND,
  JEV_ENV_COMMAND,
  SUGGEST_COMMAND,
];

function optionsOf(command: string): HookCommandOptions {
  return {
    ignoreFailure: command === SUGGEST_COMMAND,
    noticeWhenMissing: command === ROUTING_REMINDER_COMMAND,
  };
}

export function installedHookCommand(command: string): string {
  return hookCommand(command, optionsOf(command));
}

function currentFormOf(installed: unknown): unknown {
  const command = INSTALLED_COMMANDS.find((known) => typeof installed === "string" && isBareForm(installed, known, optionsOf(known)));
  return command === undefined ? installed : installedHookCommand(command);
}

function refreshedHook(hook: Record<string, unknown>): Record<string, unknown> {
  const command = currentFormOf(hook?.command);
  return command === hook?.command ? hook : { ...hook, command };
}

function refreshBareCommands(hooks: Record<string, unknown>): void {
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    hooks[event] = groups.map((group) =>
      Array.isArray(group?.hooks)
        ? { ...group, hooks: group.hooks.map(refreshedHook) }
        : group
    );
  }
}

export function withRefreshedHookCommands(settings: Record<string, unknown>): Record<string, unknown> | null {
  if (!hasBareHookCommand(settings)) return null;
  const hooks = { ...(settings.hooks as Record<string, unknown>) };
  refreshBareCommands(hooks);
  return { ...settings, hooks };
}

export function hasBareHookCommand(settings: Record<string, unknown> | null, command = ""): boolean {
  const groups = Object.values((settings?.hooks as Record<string, unknown>) ?? {}).flat() as Array<Record<string, unknown> | null>;
  return groups
    .flatMap((group) => (Array.isArray(group?.hooks) ? (group.hooks as Array<Record<string, unknown>>) : []))
    .some((hook) => typeof hook.command === "string" && hook.command.includes(command) && currentFormOf(hook.command) !== hook.command);
}

/**
 * Add the global skill/tool suggestion hook to a parsed settings object.
 *
 * UserPromptSubmit in the USER settings, so it fires in every project, indexed or
 * not; the project-level hook `init` writes keeps only retrieval. The timeout sits
 * well above the command's own ~5s self-timeout.
 *
 * Pure, non-mutating and idempotent, like its siblings.
 */
export function upsertSuggestHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  addGroup(hooks, "UserPromptSubmit", SUGGEST_COMMAND, {
    hooks: [
      {
        type: "command",
        command: installedHookCommand(SUGGEST_COMMAND),
        timeout: 10,
        statusMessage: "project-brain: suggesting skill/tool",
      },
    ],
  });

  return { ...base, hooks };
}

/**
 * Remove the suggestion hook from a parsed settings object.
 *
 * The inverse of {@link upsertSuggestHook}, narrow for {@link removeRoutingHooks}' reason:
 * the project-level context hook shares `UserPromptSubmit` and must survive.
 */
export function removeSuggestHook(existing: object | null): object {
  const base: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const hooks: Record<string, unknown> = { ...((base.hooks as Record<string, unknown>) ?? {}) };

  dropGroups(hooks, "UserPromptSubmit", [SUGGEST_COMMAND]);

  return { ...base, hooks };
}
