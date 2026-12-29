import { basename, dirname, join } from "node:path";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { batThemeUnit } from "./units-bat.js";
import { fzfThemeUnit } from "./units-fzf.js";
import { lazygitThemeUnit } from "./units-lazygit.js";
import { starshipThemeUnit } from "./units-starship.js";
import { tmuxThemeUnit } from "./units-tmux.js";
import type { AIToolRegistrar } from "../registrars/types.js";
import { resolveRerankerToken } from "../rerank/token.js";
import { profileDir } from "./chrome-profile.js";
import { INTERACTIVE_LOG_FILE } from "./log-cap.js";

/**
 * What one setup unit looks like on disk right now.
 *
 * `unavailable` is not a failure — it means the unit cannot apply on this
 * machine at all (no host detected, no skills root, Ollama absent). Such a unit
 * is shown with its reason and no checkbox rather than hidden, so nobody has to
 * wonder why a skill they expected is missing from the list.
 */
export type UnitState = "absent" | "current" | "stale" | "foreign" | "unavailable";

/** Everything a unit needs, and every path a test must be able to redirect. */
export interface SetupContext {
  dataDir: string;
  /** Registrars whose `isInstalled()` returned true. */
  installed: AIToolRegistrar[];
  /** Path the MCP entry should point at. */
  serverPath: string;
  claudeSettingsPath: string;
  recordConfigPath: string;
  selectionPath: string;
  skillTargetDirs: string[];
  recordConnection: { mode: "fresh" | "live"; cdpPort: number };
  hookStrict: { routing: boolean; worktree: boolean };
  skipOllama: boolean;
  /**
   * Overrides `ROUTING_CONFIG_PATH` (which is homedir-derived) so a test can
   * redirect it — `os.homedir()` cannot be redirected under `bun test`, unlike
   * a real process's `HOME`. Optional so `undefined` keeps meaning "use the
   * real default" in production.
   */
  routingConfigPath?: string;
  /**
   * Overrides the per-user service directory (LaunchAgents or systemd user
   * units), for the same reason as `routingConfigPath`: tests must not read or
   * write the real one.
   */
  serviceDir?: string;
  runService?: (argv: string[]) => Promise<number>;
  /**
   * Runs the `claude` CLI so a mod is installed when setup writes it. Set by the real `setup`;
   * absent in tests, which must never touch a real Claude Code install.
   */
  claudeCli?: import("./claude-tui.js").ClaudeCli;
  ollamaBin?: string | null;
  defaultOllamaServiceFiles?: string[];
  portAnswers?: (port: number) => Promise<boolean>;
  platform?: string;
  /**
   * Non-interactive token for `config:reranker`, from `--reranker-token`.
   * When absent, `apply()` falls back to `TYPESAFE_API_KEY`, then an
   * interactive prompt.
   */
  rerankerToken?: string;
  /**
   * Injectable for testing; defaults to the real `promptRerankerToken` from
   * `src/interactive.js`, which itself only prompts in a genuine interactive
   * session (see `isInteractive`).
   */
  promptRerankerToken?: () => Promise<string | null>;
  /**
   * Injectable for testing; defaults to `promptGeneralSkills` from `src/interactive.js`, which only
   * prompts in a genuine interactive session. Null keeps the saved general-use list.
   */
  promptGeneralSkills?: (
    options: import("../interactive.js").GeneralSkillOption[],
    current: string[]
  ) => Promise<string[] | null>;
  /** Set when re-applying a saved selection: an MCP entry that already exists is not rewritten. */
  keepRegistration?: boolean;
  /** The conceptualize backend from `--concept-provider`; unset keeps what `concept.json` holds. */
  conceptProvider?: import("../llm/concept-provider.js").ConceptProvider;
  /**
   * Injectable for testing; defaults to `promptConceptProvider` from `src/interactive.js`, which
   * only prompts in a genuine interactive session. Null keeps the saved backend, else anthropic.
   */
  promptConceptProvider?: (
    current: import("../llm/concept-provider.js").ConceptProvider
  ) => Promise<import("../llm/concept-provider.js").ConceptProvider | null>;
}

/**
 * One installable surface, in the one shape every surface now shares.
 *
 * Before this existed, five surfaces had five different consent shapes: MCP
 * registration and the worktree hooks were automatic, the routing hooks rode on
 * the model-routing answer, `record-config.json` was always rewritten, and five
 * skills shared a single yes/no. Nothing could be chosen independently because
 * nothing agreed on what "chosen" meant.
 */
export interface SetupUnit {
  /** Stable across releases — it is persisted in the selection file. */
  id: string;
  group: "Hosts" | "Guidance" | "Skills" | "Claude TUI" | "Neovim" | "Terminal tools" | "Other";
  label: string;
  /** One line, shown beside the checkbox. */
  description: string;
  /** Checked the first time this unit is ever offered. */
  defaultSelected: boolean;
  /**
   * Decides the first-run default from the machine when a constant cannot. Wins over
   * `defaultSelected` whenever present; a throw falls back to it.
   */
  defaultWhen?(ctx: SetupContext): Promise<boolean>;

  /** On for a saved selection that never saw this unit, so an upgrade installs it without a prompt. */
  autoOnUpgrade?: boolean;

  inspect(ctx: SetupContext): Promise<UnitState>;
  apply(ctx: SetupContext): Promise<void>;
  remove(ctx: SetupContext): Promise<void>;

  /**
   * One line about an install that setup will not change by itself, printed
   * whatever the user ticks. Null when there is nothing to say.
   */
  notice?(ctx: SetupContext): Promise<string | null>;
}

/** One-line descriptions, kept beside the ids they belong to. */
const SKILL_DESCRIPTIONS: Record<string, string> = {
  "brain-audit": "whole-project audit: dead code, orphan UI, broken flows, security findings",
  "brain-bug-hunt": "finds and documents reproducible bugs with evidence, never edits product code",
  "brain-commit": "writes commit messages in the convention the repository already uses",
  "brain-okf": "records the reasoning behind code as an Open Knowledge Format concept",
  "brain-record": "records a branch's flow as video evidence for a PR or ticket",
  "brain-style": "keeps generated code architecture-first and declarative — no comments, the why goes to the commit or the knowledge bundle",
  "brain-unslop-ui": "keeps an interface from looking AI-generated, while it is built and when it is cleaned up",
  "brain-ux-redesign": "walks real user tasks, measures how each screen spends its space, diagnoses the UX with evidence, redesigns the flows and plans their validation",
  "brain-visual-qa": "audits a rendered UI like a designer, scores it, fixes findings one commit each",
  "brain-worktree": "gives an isolated worktree its own brain and its own port",
};

/**
 * A unit per shipped skill.
 *
 * Every target directory is treated as one unit: a skill is either installed
 * everywhere it can go or nowhere. Per-root selection would be a second axis
 * nobody asked for, and six of the eight hosts share `~/.agents/skills` anyway.
 * `inspect` therefore reports the WORST state across roots, so a single stale
 * or foreign copy is visible rather than averaged away.
 */
export function skillUnits(): SetupUnit[] {
  // Imported lazily inside each method: the skills module embeds every shipped
  // markdown file as a string, and the flag parser must not pay for that.
  return Object.keys(SKILL_DESCRIPTIONS).map((name) => ({
    id: `skill:${name}`,
    group: "Skills" as const,
    label: name,
    description: SKILL_DESCRIPTIONS[name]!,
    defaultSelected: true,

    async inspect(ctx: SetupContext): Promise<UnitState> {
      if (ctx.skillTargetDirs.length === 0) return "unavailable";
      const { inspectOwnership, readSkillStamp, MANIFEST_STAMP } = await import(
        "../rules/skills.js"
      );

      const states: UnitState[] = [];
      for (const root of ctx.skillTargetDirs) {
        const skillDir = join(root, name);
        const ownership = await inspectOwnership(skillDir);
        if (ownership === "absent") states.push("absent");
        else if (ownership !== "ours") states.push("foreign");
        else {
          const stamp = await readSkillStamp(skillDir);
          states.push(stamp.hash === MANIFEST_STAMP ? "current" : "stale");
        }
      }

      // Worst-first: a problem anywhere is the answer.
      for (const worst of ["foreign", "stale", "absent"] as const) {
        if (states.includes(worst)) return worst;
      }
      return "current";
    },

    async apply(ctx: SetupContext): Promise<void> {
      const { installOneSkill } = await import("../rules/skills.js");
      await installOneSkill(ctx.skillTargetDirs, name);
    },

    async remove(ctx: SetupContext): Promise<void> {
      const { removeSkill, retireSkills } = await import("../rules/skills.js");
      const { predecessorsOf } = await import("../rules/retired-skills.js");
      for (const root of ctx.skillTargetDirs) {
        await removeSkill(join(root, name));
        await retireSkills(root, predecessorsOf(name));
      }
    },
  }));
}

/**
 * The id segment for a host.
 *
 * Lowercase with whitespace stripped, so "Claude Code" and "Gemini CLI" produce
 * ids stable enough to persist: `host:claudecode`, `host:geminicli`. Derived
 * rather than hand-mapped because the registrar list is the source of truth for
 * which hosts exist.
 */
export function hostKeyOf(name: string): string {
  return name.toLowerCase().replace(/\s+/g, "");
}

/**
 * A unit per detected host: the MCP registration and its rules file together.
 *
 * The two are ONE unit on purpose. A rules file describing an MCP server that
 * was never registered is instructions for a tool that is not there, and
 * splitting them would let a user build exactly that state.
 *
 * `inspect` can only answer honestly for hosts that expose
 * `mcpConfigTarget()`. Codex registers through `codex mcp add` against a TOML
 * only that CLI can safely rewrite, so it reports `absent` and re-applying is a
 * harmless no-op — better than claiming a state we cannot read.
 */
async function isRegistered(registrar: AIToolRegistrar): Promise<boolean> {
  const target = registrar.mcpConfigTarget?.();
  if (!target) return false;
  try {
    const parsed = JSON.parse(await Bun.file(target.path).text()) as Record<string, unknown>;
    const container = parsed[target.containerKey] as Record<string, unknown> | undefined;
    return Boolean(container && "project-brain" in container);
  } catch {
    return false;
  }
}

export function hostUnits(installed: AIToolRegistrar[]): SetupUnit[] {
  return installed.map((registrar) => ({
    id: `host:${hostKeyOf(registrar.name)}`,
    group: "Hosts" as const,
    label: registrar.name,
    description: "registers the project-brain MCP server and writes its rules file",
    defaultSelected: true,

    async inspect(ctx: SetupContext): Promise<UnitState> {
      const present = ctx.installed.some((r) => r.name === registrar.name);
      if (!present) return "unavailable";

      const target = registrar.mcpConfigTarget?.();
      if (!target) return "absent";

      let registered: boolean;
      try {
        const parsed = JSON.parse(await Bun.file(target.path).text()) as Record<string, unknown>;
        const container = parsed[target.containerKey] as Record<string, unknown> | undefined;
        registered = Boolean(container && "project-brain" in container);
      } catch {
        // Missing file, or JSONC we refuse to parse. Both mean "not registered
        // as far as we can prove", and apply() handles the JSONC case by
        // raising UnparseableConfigError, which setup already reports.
        registered = false;
      }
      if (!registered) return "absent";

      // Registration alone does not prove the rules file is still what the
      // current template would write — a stale block from an older release
      // survives here forever otherwise. A host with no rules file (VS Code,
      // Zed) has nothing to go stale.
      const rulesPath = registrar.rulesFilePath?.();
      if (!rulesPath) return "current";

      const { isGlobalRulesCurrent } = await import("../rules/global.js");
      const toolKey = hostKeyOf(registrar.name)
        .replace("claudecode", "claude")
        .replace("geminicli", "gemini");
      return (await isGlobalRulesCurrent(rulesPath, toolKey)) ? "current" : "stale";
    },

    async apply(ctx: SetupContext): Promise<void> {
      // Re-applying a saved selection after an update refreshes stale rules; a server entry that is
      // already there (with whatever env the user gave it) is left exactly as it is.
      if (!(ctx.keepRegistration && (await isRegistered(registrar)))) await registrar.register(ctx.serverPath);
      const { getGlobalRules } = await import("../rules/global.js");
      const toolKey = hostKeyOf(registrar.name)
        .replace("claudecode", "claude")
        .replace("geminicli", "gemini");
      await registrar.writeRules(await getGlobalRules(toolKey));
    },

    async remove(_ctx: SetupContext): Promise<void> {
      const { removeSection } = await import("../rules/section-marker.js");
      const target = registrar.mcpConfigTarget?.();

      if (target) {
        try {
          const parsed = JSON.parse(await Bun.file(target.path).text()) as Record<string, unknown>;
          const container = parsed[target.containerKey] as Record<string, unknown> | undefined;
          if (container && "project-brain" in container) {
            delete container["project-brain"];
            await Bun.write(target.path, `${JSON.stringify(parsed, null, 2)}\n`);
          }
        } catch {
          // Unparseable is not ours to repair — the same rule the installers use.
        }
      }

      // The rules file is a marked section inside a file the user owns, so only
      // our section goes. `removeSection` no-ops when the markers are absent.
      const rulesPath = registrar.rulesFilePath?.();
      if (rulesPath) await removeSection(rulesPath);
    },
  }));
}

/**
 * Read Claude Code's settings, distinguishing "absent" from "not ours".
 *
 * `null` means there is nothing there, which is normal on a first run.
 * `"unparseable"` means there IS content we cannot parse, and every caller
 * treats that as untouchable: rewriting it from scratch would silently replace
 * whatever the user has.
 */
async function readClaudeSettings(
  path: string
): Promise<Record<string, unknown> | null | "unparseable"> {
  let raw: string;
  try {
    raw = await Bun.file(path).text();
  } catch {
    return null;
  }
  if (raw.trim().length === 0) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return "unparseable";
  }
}

/** True when any hook group anywhere in the settings runs `command`. */
function settingsHaveCommand(settings: Record<string, unknown> | null, command: string): boolean {
  if (!settings) return false;
  return JSON.stringify(settings.hooks ?? {}).includes(command);
}

/**
 * The architecture guard owns two things: the hook and the global default
 * config. The config is seeded when the hook is first installed and survives
 * removal, since the user may have edited it or deleted it on purpose.
 */
function withGlobalArchConfig(base: SetupUnit): SetupUnit {
  const configPath = async (ctx: SetupContext) => (await import("../commands/arch.js")).globalArchConfigPath(ctx.dataDir);
  return {
    ...base,

    // Seeded only on the first install: a file the user deleted stays deleted.
    async apply(ctx) {
      const before = await base.inspect(ctx);
      await base.apply(ctx);
      if (before !== "absent" || (await base.inspect(ctx)) !== "current") return;
      await (await import("../commands/arch.js")).initGlobalArchConfig(ctx.dataDir);
    },

    async remove(ctx) {
      await base.remove(ctx);
      const path = await configPath(ctx);
      if (await Bun.file(path).exists()) console.log(`Kept ${path}; delete it by hand to drop the global default.`);
    },
  };
}

/**
 * Build a unit for one hook pair, since routing and worktree differ only in
 * which functions they call and which command proves they are installed.
 *
 * `load` is a closure rather than the two functions directly because
 * `claude-settings.js` is imported lazily — the flag parser and the checklist
 * must not pay to load it just to know a unit exists.
 */
function hookUnit(spec: {
  id: string;
  label: string;
  description: string;
  probe: string;
  strictOf: (ctx: SetupContext) => boolean;
  /** A hook that can strand a tool call is opt-in; guidance hooks, and a block that says how to get past it, default to on. */
  defaultSelected?: boolean;
  defaultWhen?: (ctx: SetupContext) => Promise<boolean>;
  load: () => Promise<{
    upsert: (existing: object | null, options: { strict: boolean }) => object;
    remove: (existing: object | null) => object;
  }>;
  /** Runs after the settings were written, e.g. to record a state marker. */
  afterApply?: (ctx: SetupContext) => Promise<void>;
  afterRemove?: (ctx: SetupContext) => Promise<void>;
}): SetupUnit {
  return {
    id: spec.id,
    group: "Guidance",
    label: spec.label,
    description: spec.description,
    defaultSelected: spec.defaultSelected ?? true,
    defaultWhen: spec.defaultWhen,

    async inspect(ctx) {
      const settings = await readClaudeSettings(ctx.claudeSettingsPath);
      if (settings === "unparseable") return "foreign";
      if (!settingsHaveCommand(settings, spec.probe)) return "absent";
      const { hasBareHookCommand } = await import("../hooks/claude-settings.js");
      return hasBareHookCommand(settings, spec.probe) ? "stale" : "current";
    },

    async apply(ctx) {
      const settings = await readClaudeSettings(ctx.claudeSettingsPath);
      if (settings === "unparseable") {
        console.warn(
          `Warning: ${ctx.claudeSettingsPath} is not valid JSON — ${spec.label} not installed.`
        );
        return;
      }
      const { upsert } = await spec.load();
      const next = upsert(settings, { strict: spec.strictOf(ctx) });
      await Bun.write(ctx.claudeSettingsPath, `${JSON.stringify(next, null, 2)}\n`);
      await spec.afterApply?.(ctx);
    },

    async remove(ctx) {
      const settings = await readClaudeSettings(ctx.claudeSettingsPath);
      if (settings !== "unparseable" && settings !== null) {
        const { remove } = await spec.load();
        await Bun.write(ctx.claudeSettingsPath, `${JSON.stringify(remove(settings), null, 2)}\n`);
      }
      await spec.afterRemove?.(ctx);
    },
  };
}

/**
 * A unit that owns one key in Claude Code's `settings.json`.
 *
 * A value already there that is not ours is `foreign` — the user's choice —
 * so apply leaves it and remove never deletes it; only the exact value this
 * unit writes is treated as ours.
 */
function settingsKeyUnit(spec: {
  id: string;
  label: string;
  description: string;
  defaultSelected: boolean;
  load: () => Promise<{
    state: (settings: Record<string, unknown> | null) => "absent" | "current" | "foreign";
    apply: (settings: Record<string, unknown> | null) => Record<string, unknown>;
    remove: (settings: Record<string, unknown>) => Record<string, unknown>;
    notice?: string;
  }>;
}): SetupUnit {
  return {
    id: spec.id,
    group: "Other",
    label: spec.label,
    description: spec.description,
    defaultSelected: spec.defaultSelected,

    async inspect(ctx) {
      const settings = await readClaudeSettings(ctx.claudeSettingsPath);
      if (settings === "unparseable") return "foreign";
      return (await spec.load()).state(settings);
    },

    async apply(ctx) {
      const settings = await readClaudeSettings(ctx.claudeSettingsPath);
      if (settings === "unparseable") {
        console.warn(
          `Warning: ${ctx.claudeSettingsPath} is not valid JSON — ${spec.label} not applied.`
        );
        return;
      }
      const key = await spec.load();
      if (key.state(settings) !== "absent") return;
      await Bun.write(ctx.claudeSettingsPath, `${JSON.stringify(key.apply(settings), null, 2)}\n`);
      if (key.notice) console.log(`\n${key.notice}`);
    },

    async remove(ctx) {
      const settings = await readClaudeSettings(ctx.claudeSettingsPath);
      if (settings === "unparseable" || settings === null) return;
      const { remove } = await spec.load();
      await Bun.write(ctx.claudeSettingsPath, `${JSON.stringify(remove(settings), null, 2)}\n`);
    },
  };
}

async function inspectRoutingSkill(skillDir: string) {
  const { inspectOwnership } = await import("../rules/skills.js");
  return inspectOwnership(skillDir);
}

/**
 * Write the routing skill unless a hand-written one occupies the directory.
 * Returns false when it was not written, so the caller keeps the guidance
 * inline instead of pointing at a skill that is not ours.
 */
async function writeRoutingSkill(skillDir: string, content: string): Promise<boolean> {
  const ownership = await inspectRoutingSkill(skillDir);
  if (ownership !== "absent" && ownership !== "ours") return false;
  await mkdir(skillDir, { recursive: true });
  await Bun.write(join(skillDir, "SKILL.md"), content);
  return true;
}

/** A rules file that points at the skill while the skill is gone: the guidance is lost. */
async function routingSkillMissing(registrar: AIToolRegistrar): Promise<boolean> {
  const skillDir = registrar.routingSkillDir?.();
  const rulesPath = registrar.rulesFilePath?.();
  if (!skillDir || !rulesPath) return false;
  const { ROUTING_SKILL_NAME } = await import("../rules/model-routing.js");
  try {
    const rules = await Bun.file(rulesPath).text();
    if (!rules.includes(`\`${ROUTING_SKILL_NAME}\``)) return false;
  } catch {
    return false;
  }
  return !existsSync(join(skillDir, "SKILL.md"));
}

/** Writes each host's model-routing section: the skill plus a pointer when the routing-skill feature is on, the full block otherwise. */
async function writeRoutingGuidance(ctx: SetupContext): Promise<void> {
  const eligible = ctx.installed.filter((r) => r.routing && r.writeModelRouting);
  if (eligible.length === 0) return;

  const { loadRoutingConfig } = await import("../rules/model-routing-config.js");
  const resolved = await loadRoutingConfig(ctx.routingConfigPath);
  for (const warning of resolved.warnings) console.warn(`Warning: ${warning}`);

  const { featureEnabled } = await import("../features.js");
  const asSkill = featureEnabled("routing-skill", ctx.dataDir);
  const { getModelRoutingSection, getModelRoutingPointer, getModelRoutingSkill } = await import("../rules/model-routing.js");
  for (const registrar of eligible) {
    try {
      const skillDir = registrar.routingSkillDir?.();
      if (skillDir && asSkill && (await writeRoutingSkill(skillDir, await getModelRoutingSkill(registrar, resolved)))) {
        await registrar.writeModelRouting!(await getModelRoutingPointer(registrar));
        continue;
      }
      if (skillDir && !asSkill && (await inspectRoutingSkill(skillDir)) === "ours") await rm(skillDir, { recursive: true, force: true });
      await registrar.writeModelRouting!(await getModelRoutingSection(registrar, resolved));
    } catch (e: any) {
      console.warn(`Warning: Failed to write model-routing guidance for ${registrar.name}: ${e.message}`);
    }
  }
}

/** The rules file is in the other form (pointer vs inline) than the routing-skill feature asks for. */
async function routingFormMismatch(registrar: AIToolRegistrar, asSkill: boolean): Promise<boolean> {
  const rulesPath = registrar.rulesFilePath?.();
  if (!registrar.routingSkillDir?.() || !rulesPath) return false;
  const { ROUTING_SKILL_NAME } = await import("../rules/model-routing.js");
  try {
    return (await Bun.file(rulesPath).text()).includes(`\`${ROUTING_SKILL_NAME}\``) !== asSkill;
  } catch {
    return false;
  }
}

/**
 * The model-routing guidance and the two hook pairs.
 *
 * All three used to share one consent decision — the hooks rode on the answer
 * to the guidance prompt, and the worktree hooks were never asked about at all.
 * They are three units now because they are three choices, and someone who
 * wants the reminder without the section (or the reverse) can now say so.
 */
export function guidanceUnits(): SetupUnit[] {
  return [
    {
      id: "guidance:model-routing",
      group: "Guidance",
      label: "Model-routing guidance",
      description: "which tier to use per task when delegating, written into each host's rules",
      defaultSelected: true,

      async inspect(ctx): Promise<UnitState> {
        const eligible = ctx.installed.filter((r) => r.routing && r.writeModelRouting);
        if (eligible.length === 0) return "unavailable";

        const { ROUTING_CONTENT_VERSION } = await import("../constants.js");
        const versions = await Promise.all(
          eligible.map(async (r) => {
            try {
              return (await r.writtenRoutingVersion?.()) ?? null;
            } catch {
              return null;
            }
          })
        );

        if (versions.every((v) => v === null)) return "absent";
        if (versions.some((v) => v === null || v < ROUTING_CONTENT_VERSION)) return "stale";
        const { featureEnabled } = await import("../features.js");
        const asSkill = featureEnabled("routing-skill", ctx.dataDir);
        for (const r of eligible) {
          if (await routingSkillMissing(r)) return "stale";
          if (await routingFormMismatch(r, asSkill)) return "stale";
        }
        return "current";
      },

      apply: writeRoutingGuidance,

      async remove(ctx): Promise<void> {
        const { removeSection } = await import("../rules/section-marker.js");
        const { ROUTING_SECTION_ID } = await import("../registrars/routing-section.js");
        for (const registrar of ctx.installed) {
          const path = registrar.rulesFilePath?.();
          if (path) await removeSection(path, ROUTING_SECTION_ID);
          const skillDir = registrar.routingSkillDir?.();
          if (skillDir && (await inspectRoutingSkill(skillDir)) === "ours") {
            await rm(skillDir, { recursive: true, force: true });
          }
        }
      },
    },

    hookUnit({
      id: "hooks:routing",
      label: "Routing hooks",
      description: "SessionStart reminder of the routing rules (Claude Code only)",
      probe: "project-brain routing-rules",
      strictOf: (ctx) => ctx.hookStrict.routing,
      load: async () => {
        const m = await import("../hooks/claude-settings.js");
        return { upsert: m.upsertRoutingHooks, remove: m.removeRoutingHooks };
      },
    }),

    hookUnit({
      id: "hooks:report-contract",
      label: "Report contract hook",
      description:
        "appends the report contract (verdict, changes, tests, risks, decisions, ~400 words, detail in a file) " +
        "to every delegation prompt that does not already set its own output format (Claude Code only); " +
        "opt-in because it rewrites the prompt the session wrote",
      probe: "project-brain report-contract",
      strictOf: () => false,
      defaultSelected: false,
      load: async () => {
        const m = await import("../hooks/claude-settings.js");
        return { upsert: m.upsertReportContractHook, remove: m.removeReportContractHook };
      },
    }),

    hookUnit({
      id: "hooks:worktree",
      label: "Worktree hooks",
      description: "worktree identity on session start, index cleanup on removal",
      probe: "project-brain worktree-hook session",
      strictOf: (ctx) => ctx.hookStrict.worktree,
      load: async () => {
        const m = await import("../hooks/claude-settings.js");
        return { upsert: m.upsertWorktreeHooks, remove: m.removeWorktreeHooks };
      },
    }),

    hookUnit({
      id: "hooks:worktree-sweep",
      label: "Worktree sweep",
      description:
        "when a session ends, remove worktrees whose branch is merged, tree is clean and no process is using them " +
        "(and delete that merged branch); unmerged or dirty work is never touched",
      probe: "project-brain worktree sweep",
      strictOf: () => false,
      load: async () => {
        const m = await import("../hooks/claude-settings.js");
        return { upsert: m.upsertWorktreeSweepHook, remove: m.removeWorktreeSweepHook };
      },
    }),

    hookUnit({
      id: "hooks:index-maintenance",
      label: "Index maintenance",
      description:
        "when a session ends, drop dead worktree indexes and compact big idle indexes in the background " +
        "(at most 2 per run, once a day each; an index any process has open is skipped)",
      probe: "project-brain maintain",
      strictOf: () => false,
      load: async () => {
        const m = await import("../hooks/claude-settings.js");
        return { upsert: m.upsertMaintenanceHook, remove: m.removeMaintenanceHook };
      },
    }),

    hookUnit({
      id: "hooks:profile-sync",
      label: "Claude profile sync",
      description:
        "when a session starts, keep every Claude Code profile (CLAUDE_CONFIG_DIR, e.g. ~/.claude-work) in step " +
        "with ~/.claude: settings, MCP servers, shared skills and plugins; each profile keeps its own changes in profile.json",
      probe: "project-brain profile sync",
      strictOf: () => false,
      load: async () => {
        const m = await import("../hooks/claude-settings.js");
        return { upsert: m.upsertProfileSyncHook, remove: m.removeProfileSyncHook };
      },
    }),

    hookUnit({
      id: "hooks:session-title",
      label: "Session title hook",
      description: "name and colour the session after the work, once the agent picks them",
      probe: "project-brain session-title apply",
      strictOf: () => false,
      load: async () => {
        const m = await import("../hooks/claude-settings.js");
        return { upsert: m.upsertSessionTitleHook, remove: m.removeSessionTitleHook };
      },
    }),

    withGlobalArchConfig(
      hookUnit({
        id: "hooks:arch-guard",
        label: "Architecture guard",
        description:
          "hexagonal layer check on every edit, with a global default in ~/.project-brain/architecture.json " +
          "(a project's own .project-brain/architecture.json overrides it); warn-only unless a config says \"mode\": \"block\" " +
          "(Claude Code only); the Jev constraint layer runs only with a TypeSafe token and sends the edit plus the okf/ constraint text to api.typesafe.ai",
        probe: "project-brain arch-guard",
        strictOf: () => false,
        load: async () => {
          const m = await import("../hooks/claude-settings.js");
          return { upsert: m.upsertArchGuardHooks, remove: m.removeArchGuardHooks };
        },
      })
    ),

    hookUnit({
      id: "hooks:style-guard",
      label: "Coding rules guard",
      description:
        "the first time an agent (the session or a sub-agent) edits a code file, injects the installed brain-style skill, " +
        "and the first time it edits an interface file, brain-unslop-ui, so the rules arrive when the work is done (Claude Code only); warn-only, local, once per session and agent; " +
        "for a file type it cannot classify and with a TypeSafe token it asks Jev, sending only the file path to api.typesafe.ai",
      probe: "project-brain style-guard",
      strictOf: () => false,
      load: async () => {
        const m = await import("../hooks/claude-settings.js");
        return { upsert: m.upsertStyleGuardHooks, remove: m.removeStyleGuardHooks };
      },
    }),

    hookUnit({
      id: "hooks:skill-gate",
      label: "Skills gate",
      description:
        "denies a tool call until the agent that makes it has loaded the skill it needs: brain-style before editing a code file, " +
        "work-unit-commits before a commit over 400 changed lines, gentle-ai-review or code-review before delegating a review; " +
        "only for skills that are installed (Claude Code only); local, nothing leaves the machine; " +
        "opt-in because every deny costs the agent a skill load and a resent call",
      probe: "project-brain skill-gate",
      strictOf: () => false,
      defaultSelected: false,
      load: async () => {
        const m = await import("../hooks/claude-settings.js");
        return { upsert: m.upsertSkillGateHooks, remove: m.removeSkillGateHooks };
      },
    }),

    hookUnit({
      id: "hooks:browser-route",
      label: "Browser route notice",
      description:
        "the first time a session uses a chrome-devtools tool, one line says to share the headless browser " +
        "(isolatedContext for a separate session; your own Chrome only when you ask) (Claude Code only)",
      probe: "project-brain browser-route",
      strictOf: () => false,
      load: async () => {
        const m = await import("../hooks/claude-settings.js");
        return { upsert: m.upsertBrowserRouteHook, remove: m.removeBrowserRouteHook };
      },
    }),

    hookUnit({
      id: "hooks:suggest",
      label: "Skill/tool suggestions",
      description:
        "suggests the best-fitting skill and MCP tool on every prompt, in any project, indexed or not " +
        "(Claude Code only); needs no token to install and stays silent without one — with a TypeSafe token it asks " +
        "Jev, sending the prompt plus the shortlisted names and descriptions to api.typesafe.ai; BRAIN_SKILL_PICKER=0 / BRAIN_TOOL_PICKER=0 turn each half off; once the context is over 30% full the same request also asks Jev whether the prompt starts an unrelated task (sending your last few prompts) and shows a one-line /clear or /compact notice, PROJECT_BRAIN_TASK_SWITCH=0 turns that off",
      probe: "project-brain suggest --stdin",
      strictOf: () => false,
      load: async () => {
        const m = await import("../hooks/claude-settings.js");
        return { upsert: m.upsertSuggestHook, remove: m.removeSuggestHook };
      },
      // The marker is what stops the SessionStart self-install from re-adding what the user dropped.
      afterApply: async (ctx) => (await import("../hooks/suggest-hook.js")).writeSuggestMarker(ctx.dataDir, "installed"),
      afterRemove: async (ctx) => (await import("../hooks/suggest-hook.js")).writeSuggestMarker(ctx.dataDir, "opted-out"),
    }),

    hookUnit({
      id: "hooks:commit-check",
      label: "Commit check",
      description:
        "before `git commit`, Jev triages the staged diff for review-worthy risk and warns about missing tests " +
        "(Claude Code only); it sends the staged diff to api.typesafe.ai, so it only works with a TypeSafe token",
      probe: "project-brain commit-check",
      strictOf: () => false,
      defaultSelected: false,
      defaultWhen: async (ctx) => (await resolveRerankerToken({ dataDir: ctx.dataDir })) !== null,
      load: async () => {
        const m = await import("../hooks/claude-settings.js");
        return { upsert: m.upsertCommitCheckHooks, remove: m.removeCommitCheckHooks };
      },
    }),

    hookUnit({
      id: "hooks:build-turn",
      label: "Build turns",
      description:
        "heavy builds (cargo build/test/check/clippy, gradle, xcodebuild, swift build/test) share this machine's cores across " +
        "every Claude Code session: builds that fit together run together, the rest wait in order; the hook prefixes the command with " +
        "`project-brain build-turn`, which waits for free cores (in auto mode it asks the agent to resend with that prefix); " +
        "local, nothing leaves the machine",
      probe: "project-brain build-turn-hook",
      strictOf: () => false,
      defaultSelected: false,
      load: async () => {
        const m = await import("../hooks/claude-settings.js");
        return { upsert: m.upsertBuildTurnHook, remove: m.removeBuildTurnHook };
      },
    }),

    hookUnit({
      id: "hooks:scoped-tests",
      label: "Scoped tests",
      description:
        "before a command that would run a whole test suite (cargo, gradle, xcodebuild, swift, bun, vitest, jest, playwright, go, " +
        "pytest, package scripts), stops it once and suggests the tests of what changed; the same command ending in `# full-suite` runs; " +
        "projects with under 20 test files are left alone (Claude Code only); local, nothing leaves the machine",
      probe: "project-brain scoped-tests",
      strictOf: () => false,
      load: async () => {
        const m = await import("../hooks/claude-settings.js");
        return { upsert: m.upsertScopedTestsHook, remove: m.removeScopedTestsHook };
      },
    }),
  ];
}

/**
 * The two units that belong to no other group.
 *
 * `embed:ollama-model` is the one unit whose `remove` does nothing, and that is
 * deliberate rather than unfinished: an Ollama model is global to the machine
 * and shared with every other tool on it. Deselecting means "stop pulling it",
 * and the confirm screen says so instead of implying a delete we would be wrong
 * to perform.
 */
export function otherUnits(): SetupUnit[] {
  return [
    {
      id: "embed:ollama-model",
      group: "Other",
      label: "Ollama model",
      description: "pulls nomic-embed-text; never deleted on removal, it is shared machine-wide",
      defaultSelected: true,

      async inspect(ctx): Promise<UnitState> {
        if (ctx.skipOllama) return "unavailable";
        const { detectEnvironment } = await import("../env/detect.js");
        const env = await detectEnvironment();
        if (!env.ollama.available) return "unavailable";
        return env.ollama.models.includes("nomic-embed-text") ? "current" : "absent";
      },

      async apply(ctx): Promise<void> {
        if (ctx.skipOllama) return;
        try {
          const proc = Bun.spawn(["ollama", "pull", "nomic-embed-text"], {
            stdout: "inherit",
            stderr: "inherit",
          });
          await proc.exited;
        } catch {
          console.warn("Warning: Failed to pull Ollama model.");
        }
      },

      async remove(): Promise<void> {
        // Intentionally empty. See the unit's description.
      },
    },
    ollamaInteractiveUnit(),
    {
      id: "config:record-connection",
      group: "Other",
      label: "brain-record config",
      description: "which Chrome brain-record drives, and on which CDP port",
      defaultSelected: true,

      async inspect(ctx): Promise<UnitState> {
        try {
          const parsed = JSON.parse(await Bun.file(ctx.recordConfigPath).text());
          return parsed.mode === ctx.recordConnection.mode &&
            parsed.cdpPort === ctx.recordConnection.cdpPort
            ? "current"
            : "stale";
        } catch {
          return "absent";
        }
      },

      async apply(ctx): Promise<void> {
        const { mkdir } = await import("node:fs/promises");
        const { dirname } = await import("node:path");
        await mkdir(dirname(ctx.recordConfigPath), { recursive: true });
        await Bun.write(
          ctx.recordConfigPath,
          `${JSON.stringify(ctx.recordConnection, null, 2)}\n`
        );
      },

      async remove(ctx): Promise<void> {
        const { rm } = await import("node:fs/promises");
        await rm(ctx.recordConfigPath, { force: true });
      },
    },
    {
      id: "config:reranker",
      group: "Other",
      label: "Jev reranker",
      description:
        "reranks search results with TypeSafe's Jev: recall@1 66.0% → 84.3%, MRR 0.761 → 0.894 on the 332-query bench — sends each query and candidate code/doc snippets to api.typesafe.ai; needs a TYPESAFE token; also exports TYPESAFE_API_KEY to Claude Code sessions",
      // Ships unchecked: unlike every other unit here, this one sends the
      // content of every search — the query AND candidate code/doc snippets —
      // to a third-party API. That is a real disclosure decision, not a
      // convenience default.
      defaultSelected: false,

      async inspect(ctx): Promise<UnitState> {
        const { resolveRerankerToken } = await import("../rerank/token.js");
        // Only a token in the FILE can be stale: it is the one apply would reuse. An
        // env-only token must not read as stale, or a plain setup would copy it to disk
        // and install a hook nobody opted into.
        const fileToken = await resolveRerankerToken({ dataDir: ctx.dataDir, env: {} });
        if (!fileToken) {
          return (await resolveRerankerToken({ dataDir: ctx.dataDir })) ? "current" : "absent";
        }

        // A file token without the export hook is where every pre-hook install sits.
        // "stale" is what makes the next setup re-apply, and apply reuses the token.
        const settings = await readClaudeSettings(ctx.claudeSettingsPath);
        if (settings === "unparseable") return "stale";
        if (!settingsHaveCommand(settings, "project-brain jev-env")) return "stale";
        const { hasBareHookCommand } = await import("../hooks/claude-settings.js");
        return hasBareHookCommand(settings, "project-brain jev-env") ? "stale" : "current";
      },

      async apply(ctx): Promise<void> {
        const { resolveRerankerToken, writeRerankerToken } = await import("../rerank/token.js");

        // The file outranks the env: inside a Claude session this hook exports the file's
        // token, so after a rotation the env holds the OLD one and must not overwrite it.
        let token =
          ctx.rerankerToken ??
          (await resolveRerankerToken({ dataDir: ctx.dataDir, env: {} })) ??
          process.env.TYPESAFE_API_KEY;
        if (!token) {
          const prompt =
            ctx.promptRerankerToken ?? (await import("../interactive.js")).promptRerankerToken;
          token = (await prompt()) ?? undefined;
        }
        if (!token) {
          throw new Error(
            "Jev reranker requires a token: pass --reranker-token <token>, set TYPESAFE_API_KEY, " +
              "or run setup interactively to be prompted."
          );
        }

        await writeRerankerToken(ctx.dataDir, token);

        const settings = await readClaudeSettings(ctx.claudeSettingsPath);
        if (settings === "unparseable") {
          console.warn(
            `Warning: ${ctx.claudeSettingsPath} is not valid JSON — TYPESAFE_API_KEY export hook not installed.`
          );
          return;
        }
        const { upsertJevEnvHooks } = await import("../hooks/claude-settings.js");
        await Bun.write(
          ctx.claudeSettingsPath,
          `${JSON.stringify(upsertJevEnvHooks(settings), null, 2)}\n`
        );
      },

      async remove(ctx): Promise<void> {
        const { removeRerankerToken } = await import("../rerank/token.js");
        await removeRerankerToken(ctx.dataDir);

        const settings = await readClaudeSettings(ctx.claudeSettingsPath);
        if (settings === "unparseable" || settings === null) return;
        const { removeJevEnvHooks } = await import("../hooks/claude-settings.js");
        if (settingsHaveCommand(settings, "project-brain jev-env")) {
          console.log(
            "Jev reranker removed. Claude Code sessions started by an older version keep TYPESAFE_API_KEY until they restart."
          );
        }
        await Bun.write(
          ctx.claudeSettingsPath,
          `${JSON.stringify(removeJevEnvHooks(settings), null, 2)}\n`
        );
      },
    },
    settingsKeyUnit({
      id: "config:auto-compact",
      label: "Auto-compact at 400K",
      description:
        "compacts long Claude Code sessions near 400K tokens instead of 967K to spend less of the plan; `claude --autocompact 1000000` restores the full window for one session",
      defaultSelected: true,
      load: async () => {
        const m = await import("./auto-compact.js");
        return {
          state: m.autoCompactState,
          apply: m.withAutoCompact,
          remove: m.withoutAutoCompact,
          notice:
            `Auto-compact: sessions now compact near 400K tokens. For a task that needs the ` +
            `whole window, start it with:\n  ${m.FULL_WINDOW_HINT}`,
        };
      },
    }),
    settingsKeyUnit({
      id: "config:no-commit-attribution",
      label: "No commit attribution",
      description:
        "stops Claude Code appending Co-Authored-By and Claude-Session trailers to commits and PRs",
      // Unchecked: it changes what every commit and PR says, in every repo on
      // the machine, and some teams want the trailer. That is theirs to decide.
      defaultSelected: false,
      load: async () => {
        const m = await import("./commit-attribution.js");
        return {
          state: m.attributionState,
          apply: m.withoutAttribution,
          remove: m.withAttributionRestored,
        };
      },
    }),
    {
      id: "config:chrome-autoconnect",
      group: "Other",
      label: "chrome-devtools autoConnect",
      description:
        "opt-in: browser tools, sub-agents included, drive your own logged-in Chrome instead of the default headless browser; needs the chrome://inspect toggle, and costs a growing attachment",

      // The only unit that ships unchecked. Every other one installs something
      // of ours; this one hands an MCP server full control of the browser the
      // user is signed into, and a default-on checkbox is how someone ends up
      // consenting to that without reading the row.
      defaultSelected: false,

      async inspect(ctx): Promise<UnitState> {
        const { entryAutoConnectState } = await import("./chrome-autoconnect.js");
        const states = (await chromeDevtoolsEntries(ctx)).map(([, entry]) =>
          entryAutoConnectState(entry)
        );
        const actionable = states.filter((s) => s !== "unsupported");

        // No entry left to edit. When a shared service runs the server instead,
        // the flag lives in that service's command, so answer from there rather
        // than claiming the machine cannot do it.
        if (actionable.length === 0) {
          const service = await findSharedChromeService(ctx);
          if (!service) return "unavailable";
          const state = entryAutoConnectState({ args: service.chromeArgs });
          if (state === "present") {
            // On the service this tool installed, the flag counts as chosen only when the owner ticked it here;
            // before that it was the default, and the shared-server unit moves it away.
            return !service.ours || (await autoConnectOptedIn(ctx)) ? "current" : "absent";
          }
          // Only the service this tool installed is ours to rewrite.
          return service.ours && state === "missing" ? "absent" : "foreign";
        }
        return actionable.every((s) => s === "present") ? "current" : "absent";
      },

      async apply(ctx): Promise<void> {
        const {
          entryAutoConnectState,
          addAutoConnect,
          TOGGLE_URL,
          REMOTE_DEBUGGING_WARNING,
          ATTACHMENT_COST_NOTE,
          argsWithAutoConnect,
        } = await import("./chrome-autoconnect.js");
        const { upsertJsonConfig } = await import("../registrars/json-config.js");

        let changed = await retargetOwnService(ctx, (a) => argsWithAutoConnect(a, profileDir(ctx.dataDir)));
        for (const { path, containerKey, names } of await chromeDevtoolsTargets(ctx)) {
          if (names.length === 0) continue;
          await upsertJsonConfig(path, (config) => {
            for (const name of names) {
              const entry = config[containerKey]?.[name];
              if (entry && entryAutoConnectState(entry) === "missing") {
                addAutoConnect(entry);
                changed = true;
              }
            }
          });
        }

        await mkdir(ctx.dataDir, { recursive: true });
        await Bun.write(autoConnectOptInPath(ctx), `${JSON.stringify({ optIn: true })}\n`);

        // The flag is half of it. Chrome refuses the connection until the user
        // flips the toggle themselves, so saying so here is not a nicety — it
        // is the difference between a working setup and a silent failure later.
        // The cost note rides along for the same reason: it is discovered as a
        // multi-gigabyte process weeks later unless it is said here.
        if (changed) {
          console.log(
            `\nchrome-devtools autoConnect: open ${TOGGLE_URL} in your Chrome and turn on ` +
              `"Allow remote debugging for this browser instance", then reconnect the MCP server.\n` +
              `${REMOTE_DEBUGGING_WARNING}\n${ATTACHMENT_COST_NOTE}`
          );
        }
      },

      async remove(ctx): Promise<void> {
        const { removeAutoConnect, argsWithoutAutoConnect } = await import("./chrome-autoconnect.js");
        const { upsertJsonConfig } = await import("../registrars/json-config.js");

        await retargetOwnService(ctx, (a) => argsWithoutAutoConnect(a, profileDir(ctx.dataDir)));
        await rm(autoConnectOptInPath(ctx), { force: true });
        for (const { path, containerKey, names } of await chromeDevtoolsTargets(ctx)) {
          if (names.length === 0) continue;
          await upsertJsonConfig(path, (config) => {
            for (const name of names) {
              const entry = config[containerKey]?.[name];
              if (entry) removeAutoConnect(entry);
            }
          });
        }
      },
    },
    {
      id: "service:chrome-shared-server",
      group: "Other",
      label: "chrome-devtools shared server",
      description:
        "one shared headless chrome-devtools browser for every session instead of one server per session; installs a login service",

      // Unchecked for the same reason as autoConnect, plus one of its own: this
      // is the only unit that installs an OS service and a Python tool. Both
      // are answers a person should give on purpose.
      defaultSelected: false,

      async inspect(ctx): Promise<UnitState> {
        const { serviceKindFor } = await import("./chrome-shared-server.js");
        if (!serviceKindFor(process.platform)) return "unavailable";

        // A replaced entry is an http entry, so it no longer answers to
        // `isChromeDevtoolsEntry` — anything still listed here is a session
        // that would keep spawning its own server.
        const stillSpawning = (await chromeDevtoolsEntries(ctx)).length > 0;

        const service = await findSharedChromeService(ctx);
        // A bridge installed by hand does the same job under another label. It
        // is theirs: reported so, and never uninstalled from here.
        if (service && !service.ours) return "foreign";

        if (service) {
          // The service is up but some host was never moved across, so the
          // machine is paying for both arrangements at once.
          // A server still on --autoConnect that nobody opted into is the old default: it puts every
          // sub-agent's pages in the owner's own Chrome, and `apply` moves it to the headless profile.
          return stillSpawning || (await isLegacyAutoConnect(ctx, service)) ? "stale" : "current";
        }

        // Nothing to move means nothing to offer: this unit only ever converts
        // an arrangement that already exists.
        return stillSpawning ? "absent" : "unavailable";
      },

      async apply(ctx): Promise<void> {
        const mod = await import("./chrome-shared-server.js");
        const { upsertJsonConfig } = await import("../registrars/json-config.js");
        const kind = mod.serviceKindFor(process.platform);
        if (!kind) return;

        // An existing service on --autoConnect that nobody opted into: put it on the headless profile.
        // `update` re-applies a unit only when it is stale, so without this the old default stayed forever.
        const running = await findSharedChromeService(ctx);
        if (running?.ours && (await isLegacyAutoConnect(ctx, running))) {
          const { argsWithoutAutoConnect } = await import("./chrome-autoconnect.js");
          const profile = profileDir(ctx.dataDir);
          await prepareProfile([`--userDataDir=${profile}`], profile);
          if (await retargetOwnService(ctx, (a) => argsWithoutAutoConnect(a, profile))) {
            console.log(
              `\nchrome-devtools shared server: it was running with --autoConnect, which opens every ` +
                `sub-agent's pages in your own Chrome. It now runs headless on its own profile. To go back, ` +
                `tick "chrome-devtools autoConnect" in setup.`
            );
          }
          if ((await chromeDevtoolsEntries(ctx)).length === 0) return;
        }

        const bridgeBin = await ensureBridge();
        if (!bridgeBin) {
          console.warn(
            `Warning: ${mod.BRIDGE_PACKAGE} is not installed and uv is not available to ` +
              `install it. Skipping the shared chrome-devtools server.`
          );
          return;
        }

        // The command to share is the one the host already runs, so every flag
        // the user already answered for — including an explicit autoConnect —
        // moves across. The one thing added is the default: a command that
        // answered neither way is shared as a headless browser.
        const { withHeadlessDefault } = await import("./chrome-autoconnect.js");
        const targets = await chromeDevtoolsTargets(ctx);
        const source = targets.flatMap((t) => t.entries).find((e) => Array.isArray(e?.args));
        if (!source) return;

        const resolved = Bun.which(source.command) ?? source.command;
        const warning = mod.ephemeralPathWarning(resolved);
        if (warning) {
          console.warn(`Warning: ${warning}`);
          return;
        }

        const profile = profileDir(ctx.dataDir);
        const port = await sharedServerPort(ctx);
        const spec = {
          port,
          bridgeBin,
          command: [resolved, ...withHeadlessDefault(source.args, profile)],
          logPath: sharedLogPath(ctx),
          path: servicePath(bridgeBin, resolved),
        };

        await prepareProfile(spec.command, profile);
        await installSharedService(kind, spec, mod, ctx);

        // Remember what each entry was, so removal restores it rather than
        // guessing a command back into existence.
        const before: Record<string, Record<string, any>> = {};
        for (const { path, containerKey, names } of targets) {
          if (names.length === 0) continue;
          before[path] = {};
          await upsertJsonConfig(path, (config) => {
            for (const name of names) {
              before[path][name] = config[containerKey][name];
              config[containerKey][name] = mod.sharedEntry(port);
            }
          });
        }
        await Bun.write(
          `${ctx.dataDir}/chrome-shared-server.json`,
          `${JSON.stringify({ port, before }, null, 2)}\n`
        );

        console.log(
          `\nchrome-devtools shared server: one process now serves every session at ` +
            `${mod.sharedUrl(port)}. Nothing bounds how large it grows, so restart it ` +
            `between long stretches of browser work:\n  ${mod.restartCommand(kind)}`
        );
      },

      async remove(ctx): Promise<void> {
        const mod = await import("./chrome-shared-server.js");
        const { upsertJsonConfig } = await import("../registrars/json-config.js");
        const { rm } = await import("node:fs/promises");
        const kind = mod.serviceKindFor(process.platform);
        if (!kind) return;

        await uninstallSharedService(kind);

        const statePath = `${ctx.dataDir}/chrome-shared-server.json`;
        let state: { before?: Record<string, Record<string, any>> } = {};
        try {
          state = JSON.parse(await Bun.file(statePath).text());
        } catch {
          // No record of what was there. The service is gone either way, and
          // inventing an stdio entry would be worse than leaving the URL.
          return;
        }

        for (const [path, entries] of Object.entries(state.before ?? {})) {
          await upsertJsonConfig(path, (config) => {
            for (const [name, entry] of Object.entries(entries)) {
              const container = Object.keys(config).find((k) => config[k]?.[name]);
              if (container) config[container][name] = entry;
            }
          });
        }
        await rm(statePath, { force: true });
      },
    },
  ];
}

function ollamaInteractiveUnit(): SetupUnit {
  const resolve = async (ctx: SetupContext) => {
    const mod = await import("./ollama-interactive.js");
    const { serviceKindFor } = await import("./chrome-shared-server.js");
    const kind = serviceKindFor(ctx.platform ?? process.platform);
    const ollamaBin = ctx.ollamaBin !== undefined ? ctx.ollamaBin : mod.findOllamaBin();
    if (!kind || !ollamaBin || ctx.skipOllama) return null;
    const runnerEnv = mod.defaultInstanceEnv(ctx.defaultOllamaServiceFiles ?? mod.defaultOllamaServiceFiles(), serviceFileReader);
    const spec = {
      ollamaBin,
      modelsDir: runnerEnv.OLLAMA_MODELS ?? mod.sharedModelsDir(),
      logPath: join(ctx.dataDir, INTERACTIVE_LOG_FILE),
      runnerEnv,
    };
    return {
      mod,
      kind,
      logPath: spec.logPath,
      file: mod.interactiveServiceFile(kind, serviceDir(kind, ctx)),
      text: mod.interactiveServiceText(kind, spec),
      uid: process.getuid?.() ?? 0,
      run: ctx.runService ?? runServiceCommand,
      portAnswers: ctx.portAnswers ?? mod.portAnswers,
    };
  };

  return {
    id: "service:ollama-interactive",
    group: "Other",
    label: "Ollama interactive lane",
    description:
      "a second Ollama on port 11435 that only answers prompt-time searches, so they never wait behind indexing; installs a login service",
    defaultSelected: false,

    async inspect(ctx): Promise<UnitState> {
      const service = await resolve(ctx);
      if (!service) return "unavailable";
      if (!existsSync(service.file)) return "absent";
      const { DEFAULT_INTERACTIVE_HOST } = await import("../embeddings/lane.js");
      const configured = (await readOllamaConfig(ctx)).interactiveHost === DEFAULT_INTERACTIVE_HOST;
      const written = (await Bun.file(service.file).text()) === service.text;
      const loaded = (await service.run(service.mod.loadedCheckCommand(service.kind, service.uid))) === 0;
      return configured && written && loaded ? "current" : "stale";
    },

    async apply(ctx): Promise<void> {
      const service = await resolve(ctx);
      if (!service) return;
      const { DEFAULT_INTERACTIVE_HOST, INTERACTIVE_PORT } = await import("../embeddings/lane.js");

      for (const argv of service.mod.stopCommands(service.kind, service.uid)) await service.run(argv);
      if (await service.portAnswers(INTERACTIVE_PORT)) {
        throw new Error(
          `port ${INTERACTIVE_PORT} is already in use by another process; stop it or point BRAIN_OLLAMA_INTERACTIVE_HOST at an instance of your own`
        );
      }

      await mkdir(dirname(service.file), { recursive: true });
      await mkdir(ctx.dataDir, { recursive: true });
      const { capLogFile } = await import("./log-cap.js");
      await capLogFile(service.logPath).catch(() => null);
      await Bun.write(service.file, service.text);
      for (const argv of service.mod.startCommands(service.kind, service.file, service.uid)) {
        const code = await service.run(argv);
        if (code !== 0) {
          await rm(service.file, { force: true });
          throw new Error(`${argv.join(" ")} exited with ${code}; the interactive Ollama service was not installed`);
        }
      }
      await writeOllamaConfig(ctx, { interactiveHost: DEFAULT_INTERACTIVE_HOST });
    },

    async remove(ctx): Promise<void> {
      const mod = await import("./ollama-interactive.js");
      const { serviceKindFor } = await import("./chrome-shared-server.js");
      await writeOllamaConfig(ctx, { interactiveHost: undefined });
      const kind = serviceKindFor(ctx.platform ?? process.platform);
      if (!kind) return;
      const file = mod.interactiveServiceFile(kind, serviceDir(kind, ctx));
      if (!existsSync(file)) return;
      for (const argv of mod.uninstallCommands(kind, process.getuid?.() ?? 0)) {
        await (ctx.runService ?? runServiceCommand)(argv);
      }
      await rm(file, { force: true });
    },
  };
}

async function readOllamaConfig(ctx: SetupContext): Promise<Record<string, unknown>> {
  const { ollamaConfigPath } = await import("../embeddings/lane.js");
  try {
    return JSON.parse(await Bun.file(ollamaConfigPath(ctx.dataDir)).text());
  } catch {
    return {};
  }
}

async function writeOllamaConfig(ctx: SetupContext, patch: { interactiveHost: string | undefined }): Promise<void> {
  const { ollamaConfigPath } = await import("../embeddings/lane.js");
  const next = { ...(await readOllamaConfig(ctx)), ...patch };
  const path = ollamaConfigPath(ctx.dataDir);
  if (next.interactiveHost === undefined) delete next.interactiveHost;
  if (Object.keys(next).length === 0) {
    await rm(path, { force: true });
    return;
  }
  await mkdir(ctx.dataDir, { recursive: true });
  await Bun.write(path, `${JSON.stringify(next, null, 2)}\n`);
}

const serviceFileReader = {
  readText(path: string): string | null {
    try {
      return readFileSync(path, "utf-8");
    } catch {
      return null;
    }
  },
  listDir(path: string): string[] {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
};

async function runServiceCommand(argv: string[]): Promise<number> {
  try {
    return await Bun.spawn(argv, { stdout: "ignore", stderr: "ignore" }).exited;
  } catch {
    return -1;
  }
}

/** The port the bridge listens on, from the recorded state or the default. */
async function sharedServerPort(ctx: SetupContext): Promise<number> {
  const { DEFAULT_PORT } = await import("./chrome-shared-server.js");
  try {
    const state = JSON.parse(await Bun.file(`${ctx.dataDir}/chrome-shared-server.json`).text());
    return typeof state.port === "number" ? state.port : DEFAULT_PORT;
  } catch {
    return DEFAULT_PORT;
  }
}

/**
 * `mcp-proxy` on PATH, installing it with uv if it is missing.
 *
 * uv puts tools in ~/.local/bin, which is not always on the PATH of the shell
 * that ran setup, so the freshly installed binary is looked for there too
 * rather than reported as a failed install.
 */
async function ensureBridge(): Promise<string | null> {
  const { bridgeInstallArgs, BRIDGE_PACKAGE } = await import("./chrome-shared-server.js");

  const found = Bun.which(BRIDGE_PACKAGE);
  if (found) return found;

  if (!Bun.which("uv")) return null;
  const proc = Bun.spawn(["uv", ...bridgeInstallArgs()], { stdout: "inherit", stderr: "inherit" });
  await proc.exited;

  const fallback = `${process.env.HOME}/.local/bin/${BRIDGE_PACKAGE}`;
  return Bun.which(BRIDGE_PACKAGE) ?? ((await Bun.file(fallback).exists()) ? fallback : null);
}

/** A PATH a login service can actually run with: it inherits almost nothing. */
function servicePath(...bins: string[]): string {
  const dirs = bins.map((b) => b.slice(0, b.lastIndexOf("/"))).filter(Boolean);
  return [...new Set([...dirs, "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(
    ":"
  );
}

function serviceDir(kind: "launchd" | "systemd", ctx?: SetupContext): string {
  if (ctx?.serviceDir) return ctx.serviceDir;
  return kind === "launchd"
    ? `${process.env.HOME}/Library/LaunchAgents`
    : `${process.env.HOME}/.config/systemd/user`;
}

async function sharedServiceFile(
  kind: "launchd" | "systemd",
  ctx?: SetupContext
): Promise<string> {
  const { SERVICE_LABEL } = await import("./chrome-shared-server.js");
  return `${serviceDir(kind, ctx)}/${SERVICE_LABEL}.${kind === "launchd" ? "plist" : "service"}`;
}

/**
 * The per-user service that runs chrome-devtools-mcp, ours or anyone's.
 *
 * Ours is checked first, so a machine carrying both reports the one this unit
 * can manage. A definition we cannot parse is skipped, not guessed at.
 */
async function findSharedChromeService(
  ctx: SetupContext
): Promise<{ file: string; ours: boolean; chromeArgs: string[] } | null> {
  const { serviceKindFor, serviceArgv, servedChromeArgs } = await import(
    "./chrome-shared-server.js"
  );
  const kind = serviceKindFor(process.platform);
  if (!kind) return null;

  const { readdir } = await import("node:fs/promises");
  const dir = serviceDir(kind, ctx);
  const ours = await sharedServiceFile(kind, ctx);
  const ext = kind === "launchd" ? ".plist" : ".service";

  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(ext));
  } catch {
    return null;
  }
  const files = names.map((n) => `${dir}/${n}`).sort((a, b) => Number(b === ours) - Number(a === ours));

  for (const file of files) {
    let text: string;
    try {
      text = await Bun.file(file).text();
    } catch {
      continue;
    }
    const argv = serviceArgv(kind, text);
    const chromeArgs = argv ? servedChromeArgs(argv) : null;
    if (!chromeArgs) continue;

    // A service no host points at is not what any session uses — it may be a
    // leftover, or somebody else's — so it answers nothing about this setup.
    const port = argv![argv!.indexOf("--port") + 1];
    if (port && (await hostsPointAt(ctx, port))) {
      return { file, ours: file === ours, chromeArgs };
    }
  }
  return null;
}

/** True when some detected host has an MCP entry whose URL is on `port`. */
async function hostsPointAt(ctx: SetupContext, port: string): Promise<boolean> {
  for (const registrar of ctx.installed) {
    const target = registrar.mcpConfigTarget?.();
    if (!target) continue;
    try {
      const config = JSON.parse(await Bun.file(target.path).text());
      const entries = Object.values(config?.[target.containerKey] ?? {}) as any[];
      if (entries.some((e) => typeof e?.url === "string" && e.url.includes(`:${port}/`))) {
        return true;
      }
    } catch {
      // Absent or unparseable: no evidence either way, so no evidence.
    }
  }
  return false;
}

/**
 * Create the dedicated profile directory (owner-only) when the command uses it, and say whether
 * anyone has signed in yet. Does nothing for a command that chose its own browser or profile.
 */
async function prepareProfile(command: string[], profile: string): Promise<void> {
  if (!command.includes(`--userDataDir=${profile}`)) return;
  const { mkdir } = await import("node:fs/promises");
  const { hasChromeProfile } = await import("./chrome-profile.js");

  await mkdir(profile, { recursive: true, mode: 0o700 });
  console.log(`\nchrome-devtools shared server: browser profile at ${profile}.`);
  if (!(await hasChromeProfile(profile, (p) => Bun.file(p).exists()))) {
    console.log("No Chrome profile there yet — to sign in once, run: project-brain browser login");
  }
}

/** Written when the owner ticks the autoConnect unit; its absence on a service with the flag means it is the old default. */
const autoConnectOptInPath = (ctx: SetupContext) => `${ctx.dataDir}/chrome-autoconnect.json`;

const autoConnectOptedIn = (ctx: SetupContext): Promise<boolean> => Bun.file(autoConnectOptInPath(ctx)).exists();

/** The service this tool installed runs --autoConnect and the owner never opted into it. */
async function isLegacyAutoConnect(
  ctx: SetupContext,
  service: { ours: boolean; chromeArgs: string[] }
): Promise<boolean> {
  if (!service.ours) return false;
  const { entryAutoConnectState } = await import("./chrome-autoconnect.js");
  return entryAutoConnectState({ args: service.chromeArgs }) === "present" && !(await autoConnectOptedIn(ctx));
}

const sharedLogPath =(ctx: SetupContext) => `${ctx.dataDir}/chrome-devtools-shared.log`;

/**
 * Rewrite the chrome-devtools-mcp arguments of the service this tool installed
 * and reload it. Returns whether anything changed; a service that is not ours,
 * or whose argv this tool would not have written, is left as it is.
 */
async function retargetOwnService(
  ctx: SetupContext,
  transform: (chromeArgs: string[]) => string[]
): Promise<boolean> {
  const mod = await import("./chrome-shared-server.js");
  const kind = mod.serviceKindFor(process.platform);
  const service = kind && (await findSharedChromeService(ctx));
  if (!kind || !service || !service.ours) return false;

  const argv = mod.serviceArgv(kind, await Bun.file(service.file).text());
  const current = argv && mod.respecServiceArgs(argv, (a) => a);
  const next = argv && mod.respecServiceArgs(argv, transform);
  if (!current || !next || current.command.join("\0") === next.command.join("\0")) return false;

  const spec = {
    ...next,
    logPath: sharedLogPath(ctx),
    path: servicePath(next.bridgeBin, next.command[0]!),
  };
  await installSharedService(kind, spec, mod, ctx);
  return true;
}

async function installSharedService(
  kind: "launchd" | "systemd",
  spec: any,
  mod: typeof import("./chrome-shared-server.js"),
  ctx?: SetupContext
): Promise<void> {
  const { mkdir } = await import("node:fs/promises");
  const file = await sharedServiceFile(kind, ctx);
  await mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true });
  await Bun.write(file, kind === "launchd" ? mod.launchdPlist(spec) : mod.systemdUnit(spec));

  const uid = process.getuid?.() ?? 0;
  const cmds =
    kind === "launchd"
      ? [
          ["launchctl", "bootout", `gui/${uid}/${mod.SERVICE_LABEL}`],
          ["launchctl", "bootstrap", `gui/${uid}`, file],
        ]
      : [
          ["systemctl", "--user", "daemon-reload"],
          ["systemctl", "--user", "enable", "--now", `${mod.SERVICE_LABEL}.service`],
        ];

  for (const cmd of cmds) {
    // `bootout` fails when nothing is loaded yet, which is the normal first
    // install — the bootstrap that follows is the one whose result matters.
    try {
      await (ctx?.runService ?? runServiceCommand)(cmd);
    } catch {
      /* reported by the bootstrap/enable that follows */
    }
  }
}

async function uninstallSharedService(kind: "launchd" | "systemd"): Promise<void> {
  const { SERVICE_LABEL } = await import("./chrome-shared-server.js");
  const { rm } = await import("node:fs/promises");
  const uid = process.getuid?.() ?? 0;

  const cmd =
    kind === "launchd"
      ? ["launchctl", "bootout", `gui/${uid}/${SERVICE_LABEL}`]
      : ["systemctl", "--user", "disable", "--now", `${SERVICE_LABEL}.service`];

  try {
    await Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" }).exited;
  } catch {
    /* already gone */
  }
  await rm(await sharedServiceFile(kind), { force: true });
}

/**
 * Every chrome-devtools MCP entry across the detected hosts' JSON configs.
 *
 * A host with no `mcpConfigTarget` (Codex, whose server map is TOML that only
 * its own CLI may rewrite) is skipped rather than guessed at, and an absent or
 * unparseable config yields nothing instead of throwing: this runs during
 * `inspect`, where the honest answer to "can't read it" is "nothing to offer".
 */
async function chromeDevtoolsTargets(
  ctx: SetupContext
): Promise<Array<{ path: string; containerKey: string; names: string[]; entries: any[] }>> {
  const { findChromeDevtoolsEntries } = await import("./chrome-autoconnect.js");
  const targets = [];

  for (const registrar of ctx.installed) {
    const target = registrar.mcpConfigTarget?.();
    if (!target) continue;

    let config: Record<string, any>;
    try {
      config = JSON.parse(await Bun.file(target.path).text());
    } catch {
      continue;
    }

    const found = findChromeDevtoolsEntries(config, target.containerKey);
    targets.push({
      path: target.path,
      containerKey: target.containerKey,
      names: found.map(([name]) => name),
      entries: found.map(([, entry]) => entry),
    });
  }

  return targets;
}

/** The [name, entry] pairs alone, for the states `inspect` reports on. */
async function chromeDevtoolsEntries(ctx: SetupContext): Promise<Array<[string, any]>> {
  const targets = await chromeDevtoolsTargets(ctx);
  return targets.flatMap((t) => t.names.map((name, i) => [name, t.entries[i]] as [string, any]));
}

/**
 * Every unit setup can offer, in display order.
 *
 * Hosts come first because everything below them depends on a host existing:
 * a skills root comes from a detected tool, and both hook units are Claude
 * Code's.
 */
export function allUnits(ctx: SetupContext): SetupUnit[] {
  return [...hostUnits(ctx.installed), routingSkillUnit(), ...guidanceUnits(), ...skillUnits(), ...claudeTuiUnits(), ...nvimUnits(), ...terminalToolUnits(), ...otherUnits(), ...featureUnits(), contextSlimUnit(), mcpPruneUnit(), mcpPruneJevUnit()];
}


/**
 * A unit that only flips a runtime feature, persisted in `features.json` for the hooks to read.
 * Present while the feature is on (the default), so unticking it maps to removal and switches it off.
 */
function featureUnit(spec: {
  id: string;
  feature: import("../features.js").FeatureId;
  label: string;
  description: string;
  group?: SetupUnit["group"];
  /** Never ticked by default, never applied by an upgrade: the user turns it on. */
  optIn?: boolean;
}): SetupUnit {
  const set = async (ctx: SetupContext, on: boolean) => {
    const { setFeature } = await import("../features.js");
    await setFeature(ctx.dataDir, spec.feature, on);
  };
  return {
    id: spec.id,
    group: spec.group ?? "Other",
    label: spec.label,
    description: spec.description,
    defaultSelected: !spec.optIn,
    autoOnUpgrade: !spec.optIn,

    async inspect(ctx): Promise<UnitState> {
      const { featureEnabled, featureEnvOptOut } = await import("../features.js");
      if (featureEnvOptOut(spec.feature)) return "unavailable";
      return featureEnabled(spec.feature, ctx.dataDir) ? "current" : "absent";
    },
    apply: (ctx) => set(ctx, true),
    remove: (ctx) => set(ctx, false),
  };
}

/** Listed before the guidance unit so its flag is set by the time the guidance is rewritten in the matching form. */
export const routingSkillUnit = (): SetupUnit =>
  featureUnit({
    id: "feature:routing-skill",
    group: "Guidance",
    feature: "routing-skill",
    label: "Model routing as an on-demand skill",
    description:
      "keeps the model-routing table out of every session's context: it loads as the brain-model-routing skill when delegating, " +
      "with a one-line pointer in the rules; unticked, the full block goes back inline. Nothing leaves the machine",
  });

export function featureUnits(): SetupUnit[] {
  return [
    featureUnit({
      id: "feature:task-switch",
      feature: "task-switch",
      label: "Task-switch notice",
      description:
        "once the context is over 30% full, shows a one-line /clear or /compact notice (never /clear while background work is running) when a prompt starts an unrelated task (rides the skill/tool suggestions hook); " +
        "with a TypeSafe token it sends your last few prompts, a 400-char excerpt of the last assistant text and the names of the last tools to api.typesafe.ai, only when a picker is on; PROJECT_BRAIN_TASK_SWITCH=0 also turns it off",
    }),
    featureUnit({
      id: "feature:search-gate",
      feature: "search-gate",
      label: "Search hook gating",
      description:
        "the per-prompt search skips acknowledgements, slash commands and pasted reports, keeps at most 5 hits, and with a reranker token drops hits scoring under 0.5; nothing extra leaves the machine",
    }),
    featureUnit({
      id: "feature:conceptualize",
      feature: "conceptualize",
      label: "Module docs after each commit",
      description:
        "the git post-commit hook runs `conceptualize`, which hands the commit message, each touched module's full diff (up to 5 modules) and its current concept doc to the chosen backend: " +
        "anthropic sends them to the Anthropic API (needs Anthropic credentials); claude-code sends them to Anthropic through your Claude Code login on your subscription quota; ollama keeps them on this machine. " +
        "Unticked, nothing is sent and the hook only syncs. PROJECT_BRAIN_CONCEPTUALIZE=0 also turns it off",
    }),
    conceptProviderUnit(),
    featureUnit({
      id: "feature:locate",
      feature: "locate",
      label: "Locate code with Haiku (opt-in)",
      description:
        "opt-in, off unless ticked or PROJECT_BRAIN_LOCATE=1 (=0 forces it off); adds the locate_code tool, which answers \"where do we do X?\" by having Haiku read the project's file map, and suggests it on such prompts. " +
        "Each call sends the question plus the project's file paths and symbol names, never file contents, to Anthropic through your Claude Code login on your subscription quota; without it the local search answers. " +
        "Open sessions see the tool after `/mcp reconnect all`",
      optIn: true,
    }),
  ];
}

/**
 * Which backend writes the module docs, persisted in `concept.json`. Chosen with
 * `--concept-provider`, or asked once when the unit is first applied in an
 * interactive run; `BRAIN_CONCEPT_PROVIDER` still outranks the file at runtime.
 */
export function conceptProviderUnit(): SetupUnit {
  return {
    id: "config:concept-provider",
    group: "Other",
    label: "Module-docs backend",
    description:
      "which backend `conceptualize` uses: anthropic (Anthropic API, needs credentials), claude-code (`claude -p` with haiku on your Claude Code login — the diffs still go to Anthropic) " +
      "or ollama (qwen3.5:4b on the local Ollama — nothing leaves the machine). Change it with --concept-provider; unticked, anthropic applies",
    defaultSelected: true,

    async inspect(ctx): Promise<UnitState> {
      const { readConceptConfig } = await import("../llm/concept-provider.js");
      const saved = readConceptConfig(ctx.dataDir);
      // A requested backend the file does not hold is pending work, ticked or not yet offered.
      if (ctx.conceptProvider && saved?.provider !== ctx.conceptProvider) return "stale";
      return saved?.provider ? "current" : "absent";
    },

    async apply(ctx): Promise<void> {
      const { readConceptConfig, writeConceptConfig, DEFAULT_CONCEPT_PROVIDER } = await import("../llm/concept-provider.js");
      const saved = readConceptConfig(ctx.dataDir);
      let provider = ctx.conceptProvider;
      if (!provider) {
        const prompt = ctx.promptConceptProvider ?? (await import("../interactive.js")).promptConceptProvider;
        provider = (await prompt(saved?.provider ?? DEFAULT_CONCEPT_PROVIDER)) ?? saved?.provider ?? DEFAULT_CONCEPT_PROVIDER;
      }
      // A model chosen for another backend would not run on this one.
      const model = saved?.provider === provider ? saved.model : undefined;
      await writeConceptConfig(ctx.dataDir, model ? { provider, model } : { provider });
    },

    async remove(ctx): Promise<void> {
      const { conceptConfigPath } = await import("../llm/concept-provider.js");
      await rm(conceptConfigPath(ctx.dataDir), { force: true });
    },
  };
}

/** Moves big user-written CLAUDE.md sections into skills; managed blocks are never touched. */
function contextSlimUnit(): SetupUnit {
  const pathsOf = (ctx: SetupContext) => {
    const dir = ctx.claudeSettingsPath ? dirname(ctx.claudeSettingsPath) : "";
    return basename(dir) === ".claude" ? { claudeDir: dir } : null;
  };
  return {
    id: "config:context-slim",
    group: "Other",
    label: "Slim CLAUDE.md",
    description:
      "moves user-written CLAUDE.md sections of 1500 tokens or more into on-demand skills (managed blocks are never touched), backed up so unticking restores them; " +
      "`project-brain context slim` stays available. Nothing leaves the machine",
    defaultSelected: true,
    autoOnUpgrade: true,

    async inspect(ctx): Promise<UnitState> {
      const paths = pathsOf(ctx);
      if (!paths || !existsSync(join(paths.claudeDir, "CLAUDE.md"))) return "unavailable";
      const { featureEnabled } = await import("../features.js");
      const { autoSlimCandidates, hasSlimBackup } = await import("../context/slim.js");
      const moved = await hasSlimBackup(paths);
      if (!featureEnabled("context-slim", ctx.dataDir) && !moved) return "absent";
      const pending = (await autoSlimCandidates(paths).catch(() => [])).length > 0;
      if (moved) return pending ? "stale" : "current";
      return pending ? "absent" : "current";
    },

    async apply(ctx): Promise<void> {
      const paths = pathsOf(ctx);
      if (!paths) return;
      const { setFeature } = await import("../features.js");
      await setFeature(ctx.dataDir, "context-slim", true);
      const { applySlim, autoSlimCandidates } = await import("../context/slim.js");
      const ids = await autoSlimCandidates(paths).catch(() => []);
      if (ids.length === 0) return;
      const result = await applySlim(paths, { ids });
      if (result.moved.length > 0) {
        console.log(`\nMoved CLAUDE.md sections into skills: ${result.moved.map((m) => m.id).join(", ")}`);
        console.log("Undo with: project-brain context slim --revert");
      }
    },

    async remove(ctx): Promise<void> {
      const { setFeature } = await import("../features.js");
      await setFeature(ctx.dataDir, "context-slim", false);
      const paths = pathsOf(ctx);
      if (!paths || !existsSync(join(paths.claudeDir, "CLAUDE.md"))) return;
      const { revertAllSlims } = await import("../context/slim.js");
      await revertAllSlims(paths);
    },
  };
}

/** Where Claude Code's `.claude.json` and transcripts live, derived from the settings path so a redirected one stays redirected. */
function pruneEnvOf(ctx: SetupContext): import("../mcpprune/prune.js").PruneEnv | null {
  const dir = ctx.claudeSettingsPath ? dirname(ctx.claudeSettingsPath) : "";
  return basename(dir) === ".claude" ? { home: dirname(dir), dataDir: ctx.dataDir } : null;
}

function mcpPruneUnit(): SetupUnit {
  return {
    id: "config:mcp-prune",
    group: "Other",
    label: "Disable unused MCP servers",
    description:
      "per project, switches off MCP servers that project has not called in 30 days (needs 10 sessions, or 14 days of history with 3 sessions in the window; never project-brain), so their tool lists and instructions stop loading; `project-brain mcp prune --revert` undoes it, PROJECT_BRAIN_MCP_PRUNE=0 opts out. Nothing leaves the machine unless you also tick the opt-in Jev assist",
    defaultSelected: true,
    autoOnUpgrade: true,

    async inspect(ctx): Promise<UnitState> {
      const env = pruneEnvOf(ctx);
      if (!env) return "unavailable";
      const { featureEnabled, featureEnvOptOut } = await import("../features.js");
      if (featureEnvOptOut("mcp-prune")) return "unavailable";
      const { planPrune, hasPruneEntries, envFromProcess } = await import("../mcpprune/prune.js");
      const { jevFromProcess } = await import("../mcpprune/judge.js");
      // Cache only: inspect backs `status`, which must stay read-only and fast.
      const full = { ...env, ...envFromProcess(), jev: await jevFromProcess(ctx.dataDir), askJev: false };
      const pending = (await planPrune(full)).some((p) => p.candidates.length > 0 || p.awaitingJev);
      // Present once anything is disabled, so unticking the unit maps to removal and runs the revert.
      if (await hasPruneEntries(env)) return pending ? "stale" : "current";
      if (!featureEnabled("mcp-prune", ctx.dataDir)) return "absent";
      return pending ? "absent" : "current";
    },

    async apply(ctx): Promise<void> {
      const env = pruneEnvOf(ctx);
      const { featureEnvOptOut, setFeature } = await import("../features.js");
      if (!env || featureEnvOptOut("mcp-prune")) return;
      await setFeature(ctx.dataDir, "mcp-prune", true);
      const { planPrune, applyPrune, envFromProcess } = await import("../mcpprune/prune.js");
      const { jevFromProcess } = await import("../mcpprune/judge.js");
      const full = { ...env, ...envFromProcess(), jev: await jevFromProcess(ctx.dataDir), askJev: true };
      const result = await applyPrune(full, await planPrune(full));
      if (result.locked) console.log("MCP prune skipped: another prune is running (init or session-end maintenance); the next setup or update retries.");
      if (result.error) console.warn(`Warning: MCP prune changed nothing: ${result.error}`);
      if (result.added.length === 0) return;
      const byProject = new Map<string, string[]>();
      for (const e of result.added) byProject.set(e.project, [...(byProject.get(e.project) ?? []), e.name]);
      console.log("\nDisabled unused MCP servers (per project):");
      for (const [project, names] of byProject) console.log(`  ${project}: ${names.join(", ")}`);
      console.log("Takes effect on the next Claude Code session. Undo with: project-brain mcp prune --revert");
    },

    async remove(ctx): Promise<void> {
      const { setFeature } = await import("../features.js");
      await setFeature(ctx.dataDir, "mcp-prune", false);
      const env = pruneEnvOf(ctx);
      if (!env) return;
      const { revertPrune } = await import("../mcpprune/prune.js");
      const reverted = await revertPrune(env);
      if (reverted.error) console.warn(`Warning: MCP prune revert: ${reverted.error}`);
    },
  };
}

/** Opt-in: lets prune ask Jev about projects with too little history, so it sends data the default prune never does. */
function mcpPruneJevUnit(): SetupUnit {
  return featureUnit({
    id: "config:mcp-prune-jev",
    feature: "mcp-prune-jev",
    label: "Jev assist for MCP pruning (opt-in)",
    description:
      "opt-in, off unless ticked or PROJECT_BRAIN_MCP_PRUNE_JEV=1 (=0 forces it off); needs a TypeSafe token. When `mcp prune --apply`, setup or update prunes a project registered with project-brain whose history is too thin, " +
      "it sends api.typesafe.ai each unused server's name and tool names plus the project's detected languages, frameworks, package manager and unscoped dependency names " +
      "(never server instructions, scoped @org packages, the package name, README text or file names), and disables only servers Jev rates under 20%. With it on, `init` also prunes its own project and the SessionEnd maintenance job prunes registered projects, always between sessions",
    optIn: true,
  });
}

/** The global rules file beside the settings file, so a redirected settings path redirects it too. */
const claudeMdOf = (ctx: SetupContext) => join(dirname(ctx.claudeSettingsPath), "CLAUDE.md");

/**
 * After a mod's files and settings entries are written, has Claude Code install it now. Only when
 * the context carries a Claude CLI (the real `setup` does; a test context does not, so no test
 * touches a real Claude install), and not for a plugin the user switched off.
 */
async function registerMod(ctx: SetupContext, settings: Record<string, unknown>, mod: import("./claude-tui.js").Mod): Promise<void> {
  if (!ctx.claudeCli) return;
  const { registerWithClaude, pluginKey } = await import("./claude-tui.js");
  const enabled = (settings.enabledPlugins ?? {}) as Record<string, unknown>;
  if (enabled[pluginKey(mod)] === false) return;
  const note = await registerWithClaude(ctx.dataDir, mod, ctx.claudeCli);
  if (note) console.warn(`Warning: ${note}.`);
}

/**
 * The Claude Code terminal setup: the activity pane mod (with the fullscreen renderer it docks in) and the reply rules.
 * Never `autoOnUpgrade`: each changes ~/.claude, so an upgrader sees them as new and decides.
 */
export function claudeTuiUnits(): SetupUnit[] {
  return [
    {
      id: "tui:activity-pane",
      group: "Claude TUI",
      label: "Activity pane",
      description:
        "installs the project-brain-activity mod (right pane with todos, commands and uncommitted changes; /activity reopens it) from a local marketplace under the project-brain data dir, " +
        'registered in ~/.claude/settings.json under extraKnownMarketplaces and enabledPlugins, and sets `tui` to "fullscreen" so the pane docks right; ' +
        "untick to remove both entries and the files and put your previous `tui` value back",
      defaultSelected: true,

      async inspect(ctx): Promise<UnitState> {
        const settings = await readClaudeSettings(ctx.claudeSettingsPath);
        if (settings === "unparseable") return "foreign";
        const { activityPaneState } = await import("./claude-tui.js");
        return activityPaneState(settings, ctx.dataDir);
      },

      async apply(ctx): Promise<void> {
        const settings = await readClaudeSettings(ctx.claudeSettingsPath);
        if (settings === "unparseable") {
          console.warn(`Warning: ${ctx.claudeSettingsPath} is not valid JSON — activity pane not installed.`);
          return;
        }
        const { activityPaneState, installActivityPane, ACTIVITY_MOD } = await import("./claude-tui.js");
        if ((await activityPaneState(settings, ctx.dataDir)) === "foreign") return;
        const next = await installActivityPane(settings, ctx.dataDir);
        await mkdir(dirname(ctx.claudeSettingsPath), { recursive: true });
        await Bun.write(ctx.claudeSettingsPath, `${JSON.stringify(next, null, 2)}\n`);
        await registerMod(ctx, next, ACTIVITY_MOD);
      },

      async remove(ctx): Promise<void> {
        const settings = await readClaudeSettings(ctx.claudeSettingsPath);
        if (settings === "unparseable" || settings === null) return;
        const { uninstallActivityPane } = await import("./claude-tui.js");
        const next = await uninstallActivityPane(settings, ctx.dataDir);
        if (next !== settings) await Bun.write(ctx.claudeSettingsPath, `${JSON.stringify(next, null, 2)}\n`);
      },
    },

    {
      id: "tui:readable-replies",
      group: "Claude TUI",
      label: "Readable replies",
      description:
        "adds a marked block to ~/.claude/CLAUDE.md: result first, full sentences, evidence at the end, no narration between tool calls; untick to delete the block (the rest of the file is untouched)",
      defaultSelected: true,

      async inspect(ctx): Promise<UnitState> {
        const { READABLE_REPLIES_CONTENT, READABLE_REPLIES_SECTION_ID } = await import("./claude-tui.js");
        const { extractSection } = await import("../markers.js");
        const text = await Bun.file(claudeMdOf(ctx)).text().catch(() => "");
        const written = extractSection(text, READABLE_REPLIES_SECTION_ID);
        if (written === null) return "absent";
        return written === READABLE_REPLIES_CONTENT ? "current" : "stale";
      },

      async apply(ctx): Promise<void> {
        const { READABLE_REPLIES_CONTENT, READABLE_REPLIES_SECTION_ID } = await import("./claude-tui.js");
        const { writeSection } = await import("../rules/section-marker.js");
        await mkdir(dirname(claudeMdOf(ctx)), { recursive: true });
        await writeSection(claudeMdOf(ctx), READABLE_REPLIES_CONTENT, READABLE_REPLIES_SECTION_ID);
      },

      async remove(ctx): Promise<void> {
        const { READABLE_REPLIES_SECTION_ID } = await import("./claude-tui.js");
        const { removeSection } = await import("../rules/section-marker.js");
        await removeSection(claudeMdOf(ctx), READABLE_REPLIES_SECTION_ID);
      },
    },

    terminalThemeUnit(),
    claudeThemeUnit(),
    skillListingUnit(),
    contextGateUnit(),
    filePreviewUnit(),
  ];
}

/** The Ghostty config (Supacode merges the same file) setup writes the Dracula theme into. */
const ghosttyConfigOf = async (ctx: SetupContext) => {
  const { ghosttyConfigPath } = await import("./terminal-theme.js");
  return ghosttyConfigPath(dirname(dirname(ctx.claudeSettingsPath)));
};

/** The Neovim setup: the colour theme now; options, keymaps, languages and tools as their own units. */
export function nvimUnits(): SetupUnit[] {
  return [nvimThemeUnit()];
}

export function terminalToolUnits(): SetupUnit[] {
  return [batThemeUnit(), fzfThemeUnit(), lazygitThemeUnit(), tmuxThemeUnit(), starshipThemeUnit()];
}

/** The Neovim config the theme files go into: $XDG_CONFIG_HOME/nvim, else ~/.config/nvim. */
const nvimConfigDirOf = async (ctx: SetupContext) => {
  const { nvimConfigDir } = await import("./nvim-theme.js");
  const home = dirname(dirname(ctx.claudeSettingsPath));
  // XDG_CONFIG_HOME belongs to the real user: a setup run against another home (a test, a sandbox) never follows it.
  return nvimConfigDir(home, home === homedir() ? process.env.XDG_CONFIG_HOME : undefined);
};

function nvimThemeUnit(): SetupUnit {
  return {
    id: "nvim:theme",
    group: "Neovim",
    label: "Neovim colour theme",
    description:
      "writes three files into your Neovim config (lua/project-brain/palette.lua, lua/project-brain/highlights.lua, lua/plugins/project-brain-theme.lua): the active theme's palette on tokyonight, with Dracula's syntax roles and diffs that read as green added, red removed and a stronger tint on changed words; " +
      "needs LazyVim; untick to delete those files (a file of yours at one of those paths is never touched)",
    defaultSelected: false,

    async inspect(ctx): Promise<UnitState> {
      const { nvimThemeState } = await import("./nvim-theme.js");
      const { themeById } = await import("../themes/index.js");
      return nvimThemeState(await nvimConfigDirOf(ctx), themeById());
    },

    async apply(ctx): Promise<void> {
      const { applyNvimTheme } = await import("./nvim-theme.js");
      const { themeById } = await import("../themes/index.js");
      await applyNvimTheme(await nvimConfigDirOf(ctx), themeById());
    },

    async remove(ctx): Promise<void> {
      const { removeNvimTheme } = await import("./nvim-theme.js");
      const { themeById } = await import("../themes/index.js");
      await removeNvimTheme(await nvimConfigDirOf(ctx), themeById());
    },
  };
}

function claudeThemeUnit(): SetupUnit {
  return {
    id: "tui:claude-theme",
    group: "Claude TUI",
    label: "Claude Code theme (Dracula)",
    description:
      "writes a Claude Code custom theme to ~/.claude/themes/project-brain-dracula.json and sets `theme` to it, so the chat, the prompt and the /diff view use the same palette as the terminal and the activity pane; " +
      "untick to delete the file and put your previous `theme` value back",
    defaultSelected: false,

    async inspect(ctx): Promise<UnitState> {
      const { claudeThemeState } = await import("./claude-theme.js");
      const { themeById } = await import("../themes/index.js");
      return claudeThemeState(ctx.claudeSettingsPath, ctx.dataDir, themeById());
    },

    async apply(ctx): Promise<void> {
      const { applyClaudeTheme } = await import("./claude-theme.js");
      const { themeById } = await import("../themes/index.js");
      await applyClaudeTheme(ctx.claudeSettingsPath, ctx.dataDir, themeById());
    },

    async remove(ctx): Promise<void> {
      const { removeClaudeTheme } = await import("./claude-theme.js");
      const { themeById } = await import("../themes/index.js");
      await removeClaudeTheme(ctx.claudeSettingsPath, ctx.dataDir, themeById());
    },
  };
}

function terminalThemeUnit(): SetupUnit {
  return {
    id: "tui:terminal-theme",
    group: "Claude TUI",
    label: "Terminal theme (Dracula)",
    description:
      "adds a marked block to your Ghostty config (Supacode reads the same file): Dracula colours, background opacity 0.88 and blur 20 (tabs and pills included), matching the activity pane; untick to delete only the block",
    defaultSelected: false,

    async inspect(ctx): Promise<UnitState> {
      const { readTerminalConfig, terminalThemeState } = await import("./terminal-theme.js");
      return terminalThemeState(await readTerminalConfig(await ghosttyConfigOf(ctx)));
    },

    async apply(ctx): Promise<void> {
      const { applyTerminalTheme } = await import("./terminal-theme.js");
      await applyTerminalTheme(await ghosttyConfigOf(ctx));
    },

    async remove(ctx): Promise<void> {
      const { removeTerminalTheme } = await import("./terminal-theme.js");
      await removeTerminalTheme(await ghosttyConfigOf(ctx));
    },
  };
}

/** Where Claude Code keeps its transcripts, beside the settings file so a redirected one stays redirected. */
const projectsRootOf = (ctx: SetupContext) => join(dirname(ctx.claudeSettingsPath), "projects");

/** Installed skills for the general-use prompt, the most used first: a suggestion, never a tick. */
async function generalSkillOptions(ctx: SetupContext): Promise<import("../interactive.js").GeneralSkillOption[]> {
  const { discoverSkills } = await import("../skills/discovery.js");
  const { readSkillUsage } = await import("../skills/usage.js");
  const home = dirname(dirname(ctx.claudeSettingsPath));
  // The list applies to every session, so a skill local to the directory setup runs in is no candidate.
  const skills = await discoverSkills({ home, projectDir: home, cacheDir: ctx.dataDir }).catch(() => []);
  const usage = (await readSkillUsage(ctx.dataDir))?.skills ?? {};
  return skills
    .map((skill) => ({ name: skill.name, uses: usage[skill.name]?.count }))
    .sort((a, b) => (b.uses ?? 0) - (a.uses ?? 0) || a.name.localeCompare(b.name));
}

function skillListingUnit(): SetupUnit {
  return {
    id: "tui:skill-listing",
    group: "Claude TUI",
    label: "Compact skill listing",
    description:
      "installs the project-brain-skill-listing mod, which trims each session's skill listing: " +
      "with a Jev token it lists no skill but your general-use ones and the suggest hook brings each prompt's skills in full; " +
      "without one, or after three failed picks, every name stays and the brain-* skills and those you used most in 30 days keep their description. " +
      "Asks for your general-use skills, which always keep it (~/.project-brain/skills.json); untick to remove the mod",
    // Unchecked, unlike its siblings: it changes what the model knows about every skill, trading
    // descriptions for tokens, and a skill reduced to its name is easier to overlook. That trade is
    // the user's to make.
    defaultSelected: false,

    async inspect(ctx): Promise<UnitState> {
      const settings = await readClaudeSettings(ctx.claudeSettingsPath);
      if (settings === "unparseable") return "foreign";
      const { modState, SKILL_LISTING_MOD } = await import("./claude-tui.js");
      return modState(settings, ctx.dataDir, SKILL_LISTING_MOD);
    },

    async apply(ctx): Promise<void> {
      const settings = await readClaudeSettings(ctx.claudeSettingsPath);
      if (settings === "unparseable") {
        console.warn(`Warning: ${ctx.claudeSettingsPath} is not valid JSON — compact skill listing not installed.`);
        return;
      }
      const { installMod, modState, SKILL_LISTING_MOD } = await import("./claude-tui.js");
      if ((await modState(settings, ctx.dataDir, SKILL_LISTING_MOD)) === "foreign") return;

      const { refreshSkillUsage } = await import("../skills/usage.js");
      await refreshSkillUsage({ dataDir: ctx.dataDir, projectsRoot: projectsRootOf(ctx) }).catch(() => null);

      const { readSkillsConfig, writeGeneralList } = await import("../skills/config.js");
      const prompt = ctx.promptGeneralSkills ?? (await import("../interactive.js")).promptGeneralSkills;
      const general = await prompt(await generalSkillOptions(ctx), readSkillsConfig(ctx.dataDir, {}).general);
      if (general !== null) await writeGeneralList(ctx.dataDir, general);

      const next = await installMod(settings, ctx.dataDir, SKILL_LISTING_MOD);
      await mkdir(dirname(ctx.claudeSettingsPath), { recursive: true });
      await Bun.write(ctx.claudeSettingsPath, `${JSON.stringify(next, null, 2)}\n`);
      await registerMod(ctx, next, SKILL_LISTING_MOD);
    },

    async remove(ctx): Promise<void> {
      const settings = await readClaudeSettings(ctx.claudeSettingsPath);
      if (settings === "unparseable" || settings === null) return;
      const { uninstallMod, SKILL_LISTING_MOD } = await import("./claude-tui.js");
      const next = await uninstallMod(settings, ctx.dataDir, SKILL_LISTING_MOD);
      if (next !== settings) await Bun.write(ctx.claudeSettingsPath, `${JSON.stringify(next, null, 2)}\n`);
      const { skillUsagePath } = await import("../skills/usage.js");
      await rm(skillUsagePath(ctx.dataDir), { force: true });
    },
  };
}

function filePreviewUnit(): SetupUnit {
  return {
    id: "tui:file-preview",
    group: "Claude TUI",
    label: "File preview",
    description:
      "installs the project-brain-file-preview mod: under each Read, Edit and Write row and each reply that names files, a path to click for a preview (a floating window in the project's running Neovim, else a Supacode tab, else a pane) and an `open` that opens the file in your editor (PB_EDITOR, VISUAL, EDITOR, else nvim); " +
      "only files inside the project (never when it is your home folder or /), never secret-like names (.env*, keys, credentials, tokens, kube and docker configs) and never content that looks like a key or token. " +
      "With the activity pane also installed, the controls show only on the tool rows the pane leaves visible; untick to remove the mod",
    defaultSelected: false,

    async inspect(ctx): Promise<UnitState> {
      const settings = await readClaudeSettings(ctx.claudeSettingsPath);
      if (settings === "unparseable") return "foreign";
      const { modState, FILE_PREVIEW_MOD } = await import("./claude-tui.js");
      return modState(settings, ctx.dataDir, FILE_PREVIEW_MOD);
    },

    async apply(ctx): Promise<void> {
      const settings = await readClaudeSettings(ctx.claudeSettingsPath);
      if (settings === "unparseable") {
        console.warn(`Warning: ${ctx.claudeSettingsPath} is not valid JSON — file preview not installed.`);
        return;
      }
      const { installMod, modState, FILE_PREVIEW_MOD } = await import("./claude-tui.js");
      if ((await modState(settings, ctx.dataDir, FILE_PREVIEW_MOD)) === "foreign") return;
      const next = await installMod(settings, ctx.dataDir, FILE_PREVIEW_MOD);
      await mkdir(dirname(ctx.claudeSettingsPath), { recursive: true });
      await Bun.write(ctx.claudeSettingsPath, `${JSON.stringify(next, null, 2)}\n`);
      await registerMod(ctx, next, FILE_PREVIEW_MOD);
    },

    async remove(ctx): Promise<void> {
      const settings = await readClaudeSettings(ctx.claudeSettingsPath);
      if (settings === "unparseable" || settings === null) return;
      const { uninstallMod, FILE_PREVIEW_MOD } = await import("./claude-tui.js");
      const next = await uninstallMod(settings, ctx.dataDir, FILE_PREVIEW_MOD);
      if (next !== settings) await Bun.write(ctx.claudeSettingsPath, `${JSON.stringify(next, null, 2)}\n`);
    },
  };
}

function contextGateUnit(): SetupUnit {
  return {
    id: "tui:context-gate",
    group: "Claude TUI",
    label: "Context gate",
    description:
      "installs the project-brain-context-gate mod: before context another hook injects reaches the model, Jev judges whether this prompt needs it, " +
      "and what it does not need is left out (~/.project-brain/context-gate-log.json lists what was dropped). " +
      "engram, project-brain and the signatures you list under contextAllow in ~/.project-brain/skills.json are never filtered; " +
      "every answer is replayed on resume so the prompt cache holds. Needs a Jev token: your prompt and the injected text it judges are sent to api.typesafe.ai; untick to remove the mod",
    defaultSelected: false,

    async inspect(ctx): Promise<UnitState> {
      const settings = await readClaudeSettings(ctx.claudeSettingsPath);
      if (settings === "unparseable") return "foreign";
      const { modState, CONTEXT_GATE_MOD } = await import("./claude-tui.js");
      return modState(settings, ctx.dataDir, CONTEXT_GATE_MOD);
    },

    async apply(ctx): Promise<void> {
      const settings = await readClaudeSettings(ctx.claudeSettingsPath);
      if (settings === "unparseable") {
        console.warn(`Warning: ${ctx.claudeSettingsPath} is not valid JSON — context gate not installed.`);
        return;
      }
      const { installMod, modState, CONTEXT_GATE_MOD } = await import("./claude-tui.js");
      if ((await modState(settings, ctx.dataDir, CONTEXT_GATE_MOD)) === "foreign") return;
      const next = await installMod(settings, ctx.dataDir, CONTEXT_GATE_MOD);
      await mkdir(dirname(ctx.claudeSettingsPath), { recursive: true });
      await Bun.write(ctx.claudeSettingsPath, `${JSON.stringify(next, null, 2)}\n`);
      await registerMod(ctx, next, CONTEXT_GATE_MOD);
    },

    async remove(ctx): Promise<void> {
      const settings = await readClaudeSettings(ctx.claudeSettingsPath);
      if (settings === "unparseable" || settings === null) return;
      const { uninstallMod, CONTEXT_GATE_MOD } = await import("./claude-tui.js");
      const next = await uninstallMod(settings, ctx.dataDir, CONTEXT_GATE_MOD);
      if (next !== settings) await Bun.write(ctx.claudeSettingsPath, `${JSON.stringify(next, null, 2)}\n`);
    },
  };
}
