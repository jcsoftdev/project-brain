import { join } from "node:path";
import { homedir } from "node:os";
import { mkdir } from "node:fs/promises";
import { detectEnvironment, type Environment } from "../env/detect.js";
import { getRegistrars, type AIToolRegistrar } from "../registrars/types.js";
import { UnparseableConfigError, standardServerEntry, withoutKeys } from "../registrars/json-config.js";
import {
  parseConceptProviderFlag,
  parseRecordConnectionFlag,
  parseRerankerTokenFlag,
  parseRoutingHookFlag,
  parseUnitFlags,
  parseWorktreeHookFlag,
} from "../cli-args.js";
import { getSkillTargetDirs, inspectOwnership, type SkippedTarget } from "../rules/skills.js";
import { allUnits, type SetupContext, type SetupUnit, type UnitState } from "../setup/units.js";
import { computePlan, initialChecked, promptSeed, type PlanRow } from "../setup/plan.js";
import {
  loadSelection,
  saveSelection,
  membership,
  isNewUnit,
  mergeSelection,
  readSelection,
  readWhatsNewCache,
  writeWhatsNewCache,
  type AnnouncedUnit,
} from "../setup/selection.js";
import { renderPlan } from "../setup/render.js";
import { isInteractive } from "../interactive.js";
import { VERSION } from "../constants.js";

export interface SetupOptions {
  dataDir?: string;
  skipOllama?: boolean;
  skipRegistration?: boolean;
  /** Injectable for testing; defaults to the real getRegistrars(). */
  registrars?: AIToolRegistrar[];
  /** Injectable for testing; defaults to the real ~/.project-brain/model-routing.json. */
  routingConfigPath?: string;
  /** Whether the PreToolUse routing guard should be strict, if "hooks:routing" is selected. */
  routingHook?: { strict: boolean };
  /**
   * Worktree-hook strictness. Whether the hooks themselves are installed is the
   * "hooks:worktree" unit's own concern; `strict` adds the blocking PreToolUse
   * guard and is never a default.
   */
  worktreeHook?: { strict: boolean };
  /** Injectable for testing; defaults to ~/.claude/settings.json. */
  claudeSettingsPath?: string;
  /**
   * brain-record's connection-mode preference: whether the skill drives a
   * fresh, logged-out `--user-data-dir` Chrome profile (the safe default) or
   * the user's own logged-in session via the `chrome://inspect` remote-debugging
   * toggle, plus which CDP port to connect on. Never asked and never defaults to
   * "live" — see `parseRecordConnectionFlag`'s doc comment for why.
   */
  recordConnection?: { mode: "fresh" | "live"; cdpPort: number };
  /**
   * Non-interactive token for the `config:reranker` unit, from
   * `--reranker-token`. See `SetupContext.rerankerToken`.
   */
  rerankerToken?: string;
  /**
   * Injectable for testing; defaults to the real `promptRerankerToken` from
   * `src/interactive.js`. See `SetupContext.promptRerankerToken`.
   */
  promptRerankerToken?: () => Promise<string | null>;
  /** The conceptualize backend from `--concept-provider`. Unset keeps the saved one. */
  conceptProvider?: SetupContext["conceptProvider"];
  /** Injectable for testing. See `SetupContext.promptConceptProvider`. */
  promptConceptProvider?: SetupContext["promptConceptProvider"];
  /**
   * Injectable for testing; defaults to `<dataDir>/record-config.json`, NOT a
   * fixed homedir() constant — tying it to the already-injected `dataDir` is
   * what keeps every other setup test, which never mentions this preference,
   * from writing into the developer's real ~/.project-brain during a run.
   */
  recordConfigPath?: string;
  /**
   * Injectable for testing; defaults to getSkillTargetDirs(registeredTools).
   * Tests MUST set this — the default resolves against homedir(), so a suite
   * that injects fake registrars would otherwise write skills into the
   * developer's real ~/.claude/skills.
   */
  skillTargetDirs?: string[];
  /**
   * Injectable for testing; defaults to `<dataDir>/setup-selection.json`.
   *
   * Tied to the already-injected `dataDir` rather than a homedir() constant,
   * exactly like `recordConfigPath` — and for a sharper reason: the units this
   * path governs can DELETE, and `os.homedir()` under `bun test` ignores a
   * runtime HOME change, so a suite cannot redirect a homedir default.
   */
  selectionPath?: string;
  /** Non-interactive override for the unit checklist, from `parseUnitFlags`. */
  units?: { mode: "default" | "explicit"; selected: string[] };
  /**
   * Re-apply the saved selection with no prompts (what `update` runs after an
   * install). Selected units are refreshed, declined ones are left exactly as
   * they are, and a unit never offered is touched only if it is already
   * installed — an upgrade never installs something nobody chose.
   */
  applySaved?: boolean;
  /** Suppress the plan table (the caller prints its own summary). */
  quiet?: boolean;
  /**
   * `setup --new`: offer only the units that shipped after the saved selection was written and
   * are not on disk, and leave every other unit and every earlier answer exactly as it is.
   */
  onlyNew?: boolean;
  /**
   * `setup --new --yes`: enable, with no prompt and no confirmation, only the new units that are
   * on by default unconditionally. A unit whose default depends on the machine (`defaultWhen`, e.g.
   * a hook that turns on when a TypeSafe token exists) or that is off by default (every opt-in one)
   * is neither enabled nor declined: it stays new.
   */
  acceptDefaults?: boolean;
  /**
   * `setup --new --with/--without`: the units named to enable and to decline. A new unit named in
   * neither stays undecided, rather than being recorded as declined.
   */
  newAnswer?: { enable: string[]; decline: string[] };
  /**
   * Injectable for testing; defaults to the real `promptUnitSelection` from
   * `src/interactive.js`. Every other prompt in this file is injectable and the
   * existing suite depends on that, so this one is too.
   */
  promptUnitSelection?: (
    rows: Omit<PlanRow, "action">[],
    seed?: ReadonlySet<string>
  ) => Promise<string[] | null>;
}

export interface SetupResult {
  dataDir: string;
  env: Environment;
  registeredTools: string[];
  /** Every detected tool, whether or not its MCP registration succeeded.
   *  Skill targets derive from this, not from registeredTools. */
  installedTools: string[];
  /** Human-readable manual-setup instructions for registrars that could not
   *  safely auto-register (e.g. an unparseable config file). */
  manualInstructions: string[];
  /** Skill directories actually written. Empty when the install was
   *  declined, skipped, or had no target. */
  skillTargets: string[];
  /** Targets left untouched because ownership could not be proven. */
  skillSkipped: SkippedTarget[];
  /** Which routing hooks were installed into Claude Code's global settings. */
  routingHooks: { installed: boolean; strict: boolean };
  /** Whether the worktree hooks were written, and whether the spawn guard came with them. */
  worktreeHooks: { installed: boolean; strict: boolean };
  /** brain-record's connection-mode preference, as written to record-config.json. */
  recordConnection: { mode: "fresh" | "live"; cdpPort: number };
  /** Every unit, its inspected state and the action taken. */
  units: PlanRow[];
  /** Where the selection was written. */
  selectionPath: string;
}

/** Tool names whose settings file is commonly hand-edited as JSONC (comments allowed). */
const JSONC_TOOLS = new Set(["Zed", "VS Code"]);

function buildManualInstructions(
  toolName: string,
  err: UnparseableConfigError,
  rejectedKeys: readonly string[]
): string {
  const jsoncHint = JSONC_TOOLS.has(toolName)
    ? ` This file commonly contains JSONC comments — project-brain does not rewrite JSONC files to avoid stripping your comments.`
    : "";
  const snippet = JSON.stringify(
    withoutKeys(standardServerEntry("<path-to-project-brain>"), rejectedKeys),
    null,
    2
  );
  return (
    `${toolName} config at ${err.configPath} is not valid JSON (JSONC/comments?)` +
    ` — add this entry manually:${jsoncHint}\n${snippet}`
  );
}

/**
 * Where Claude Code keeps its settings, with an env override that exists for one
 * concrete reason: **Bun's `os.homedir()` ignores a runtime `HOME` change.**
 *
 *   bun  -e 'process.env.HOME="/tmp/x"; homedir()'  -> the real home
 *   node -e 'process.env.HOME="/tmp/x"; homedir()'  -> /tmp/x
 *
 * So a test running under `bun test` CANNOT redirect this path by setting HOME,
 * and the suite has calls that pass no explicit path. A full `bun test` run was
 * once observed writing real hooks into a developer's own settings.json.
 */
function defaultClaudeSettingsPath(): string {
  return process.env.BRAIN_CLAUDE_SETTINGS ?? join(homedir(), ".claude", "settings.json");
}

const DEFAULT_DATA_DIR = join(homedir(), ".project-brain");

/**
 * Assemble the final `SetupResult` from the plan, in the one place both the
 * cancel path and the normal return call into — so the two can never disagree
 * about the shape they hand back.
 *
 * `failed` names unit ids whose `apply()`/`remove()` threw during this run
 * (empty on the cancel path, since nothing was ever applied). It is what keeps
 * `registeredTools` reporting only hosts that ACTUALLY registered, not merely
 * hosts the plan intended to register — a distinction the plan alone cannot
 * make, because its `action` is computed before apply() ever runs.
 */
async function buildResult(
  ctx: SetupContext,
  env: Environment,
  dataDir: string,
  plan: PlanRow[],
  manualInstructions: string[],
  failed: Set<string> = new Set()
): Promise<SetupResult> {
  const acted = (id: string) =>
    plan.some((p) => p.id === id && (p.action === "install" || p.action === "update"));

  const routingHooks = {
    installed: acted("hooks:routing"),
    strict: ctx.hookStrict.routing && acted("hooks:routing"),
  };
  const worktreeHooks = {
    installed: acted("hooks:worktree"),
    strict: ctx.hookStrict.worktree && acted("hooks:worktree"),
  };
  const skillTargets = plan
    .filter((p) => p.group === "Skills" && (p.action === "install" || p.action === "update"))
    .flatMap((p) => ctx.skillTargetDirs.map((d) => join(d, p.label)));
  const registeredTools = plan
    .filter(
      (p) =>
        p.group === "Hosts" &&
        (p.action === "install" || p.action === "update") &&
        !failed.has(p.id)
    )
    .map((p) => p.label);

  // A `blocked` skill (a foreign copy on at least one root) does not go
  // through `installOneSkill`, which is where the old `skillSkipped` entries
  // used to come from — the unit is all-or-nothing, so `apply()` is never
  // called for it. Re-checking ownership here, only for blocked skill rows,
  // is what keeps this field naming the SPECIFIC foreign directory rather
  // than guessing from the unit's single aggregate state.
  const skillSkipped: SkippedTarget[] = [];
  for (const row of plan) {
    if (row.group !== "Skills" || row.action !== "blocked") continue;
    for (const root of ctx.skillTargetDirs) {
      const dir = join(root, row.label);
      const ownership = await inspectOwnership(dir);
      if (ownership !== "absent" && ownership !== "ours") {
        skillSkipped.push({ dir, reason: ownership });
      }
    }
  }

  return {
    dataDir,
    env,
    registeredTools,
    installedTools: ctx.installed.map((r) => r.name),
    manualInstructions,
    skillTargets,
    skillSkipped,
    routingHooks,
    worktreeHooks,
    recordConnection: ctx.recordConnection,
    units: plan,
    selectionPath: ctx.selectionPath,
  };
}

async function readRecordConnection(path: string): Promise<{ mode: "fresh" | "live"; cdpPort: number } | undefined> {
  try {
    const parsed = JSON.parse(await Bun.file(path).text()) as { mode?: unknown; cdpPort?: unknown };
    if ((parsed.mode === "fresh" || parsed.mode === "live") && Number.isInteger(parsed.cdpPort)) {
      return { mode: parsed.mode, cdpPort: parsed.cdpPort as number };
    }
  } catch {
    /* none saved */
  }
  return undefined;
}

/**
 * Core setup logic — testable with injectable options.
 */
export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  const dataDir = options.dataDir ?? DEFAULT_DATA_DIR;

  // 1. Create data directory
  await mkdir(dataDir, { recursive: true });

  // 2. Detect environment
  const env = await detectEnvironment();

  // 3. Ollama pulling is a unit now (`embed:ollama-model`) — no standalone step here.

  // 4. Detect hosts. Registration itself is a unit, so this loop only detects.
  const installedRegistrars: AIToolRegistrar[] = [];
  if (!options.skipRegistration) {
    const registrars = options.registrars ?? (await getRegistrars());
    for (const registrar of registrars) {
      if (await registrar.isInstalled()) installedRegistrars.push(registrar);
    }
  }

  const recordConfigPath = options.recordConfigPath ?? join(dataDir, "record-config.json");
  // Re-applying a saved selection has no flags to say otherwise, so what is on disk is the answer;
  // defaulting would quietly turn a user's live/9333 back into fresh/9222.
  const savedConnection = options.applySaved ? await readRecordConnection(recordConfigPath) : undefined;

  const ctx: SetupContext = {
    dataDir,
    installed: installedRegistrars,
    serverPath: Bun.which("project-brain") ?? join(import.meta.dir, "../../src/cli.ts"),
    claudeSettingsPath: options.claudeSettingsPath ?? defaultClaudeSettingsPath(),
    keepRegistration: options.applySaved,
    recordConfigPath,
    selectionPath: options.selectionPath ?? join(dataDir, "setup-selection.json"),
    skillTargetDirs:
      options.skillTargetDirs ?? getSkillTargetDirs(installedRegistrars.map((r) => r.name)),
    recordConnection: options.recordConnection ?? savedConnection ?? { mode: "fresh", cdpPort: 9222 },
    hookStrict: {
      routing: options.routingHook?.strict ?? false,
      worktree: options.worktreeHook?.strict ?? false,
    },
    skipOllama: options.skipOllama ?? false,
    routingConfigPath: options.routingConfigPath,
    rerankerToken: options.rerankerToken,
    promptRerankerToken: options.promptRerankerToken,
    conceptProvider: options.conceptProvider,
    promptConceptProvider: options.promptConceptProvider,
  };

  // Preserved from the previous implementation: UnparseableConfigError from a
  // host's apply() still becomes a manual-setup instruction in the result.
  const manualInstructions: string[] = [];

  // 5. Inspect every unit BEFORE anything is drawn or written. This is what
  // lets the checklist report disk rather than assumption.
  const selection = await loadSelection(ctx.selectionPath);

  const everyUnit = allUnits(ctx);
  const inspectedAll = await Promise.all(
    everyUnit.map(async (unit) => {
      const state = await unit.inspect(ctx).catch(() => "absent" as UnitState);
      const seen = membership(selection, unit.id);
      const defaultSelected = (await unit.defaultWhen?.(ctx).catch(() => undefined)) ?? unit.defaultSelected;
      return {
        id: unit.id,
        label: unit.label,
        group: unit.group,
        description: unit.description,
        state,
        membership: seen,
        chosen: initialChecked(state, seen, defaultSelected, selection !== null),
        seed: promptSeed(state, seen, defaultSelected, selection !== null),
        defaultSelected,
      };
    })
  );
  const inspected = options.onlyNew
    ? inspectedAll.filter((r) => isNewUnit(r.state, r.membership, selection !== null))
    : inspectedAll;
  const units = everyUnit.filter((u) => inspected.some((r) => r.id === u.id));

  if (!options.quiet) {
    for (const unit of units) {
      const line = await unit.notice?.(ctx).catch(() => null);
      if (line) console.log(`\n${line}`);
    }
  }

  // 6. Resolve the ticks: explicit flags win, then the prompt, then the seeds.
  //
  // `cancelled()` is the one "write nothing" exit — reached both when the
  // checklist itself is cancelled and when the confirm screen below is
  // declined, so the two paths can never drift into reporting different
  // shapes for the same "nothing happened" outcome.
  const cancelled = () =>
    buildResult(
      ctx,
      env,
      dataDir,
      computePlan(inspected.map((r) => ({ ...r, chosen: false }))),
      manualInstructions
    );

  let chosenIds: string[];
  // The ids this run answers for; null means every offered row (the checklist and plain setup).
  let decided: Set<string> | null = null;
  if (options.onlyNew && inspected.length === 0) return cancelled();
  if (options.onlyNew && options.acceptDefaults) {
    const onByDefault = new Set(units.filter((u) => u.defaultSelected && !u.defaultWhen).map((u) => u.id));
    chosenIds = inspected.filter((r) => onByDefault.has(r.id)).map((r) => r.id);
    decided = new Set(chosenIds);
  } else if (options.onlyNew && options.newAnswer) {
    const declined = new Set(options.newAnswer.decline);
    chosenIds = options.newAnswer.enable.filter((id) => !declined.has(id));
    decided = new Set([...chosenIds, ...declined]);
  } else if (options.applySaved) {
    // hasSelection=true, defaultSelected=false: selected -> on, declined -> off,
    // unseen -> on only when already on disk.
    const auto = new Set(units.filter((u) => u.autoOnUpgrade).map((u) => u.id));
    chosenIds = inspected
      .filter(
        (r) =>
          initialChecked(r.state, r.membership, false, true) ||
          (auto.has(r.id) && r.membership === "unseen" && r.state !== "unavailable" && r.state !== "foreign")
      )
      .map((r) => r.id);
  } else if (options.units?.mode === "explicit") {
    chosenIds = options.units.selected;
  } else {
    // The checklist is seeded from `seed`, not `chosen`: a first run shows
    // only what is already on disk ticked, so nothing installs that the user
    // did not tick. `chosen` stays the answer for a run with no human.
    const seed = new Set(inspected.filter((r) => r.seed).map((r) => r.id));
    const answer = await (options.promptUnitSelection ??
      (await import("../interactive.js")).promptUnitSelection)(inspected, seed);
    if (answer === null) {
      // Cancelled. Write nothing, including the selection file.
      return cancelled();
    }
    chosenIds = answer;
  }

  const chosen = new Set(chosenIds);
  const plan = computePlan(inspected.map((row) => ({ ...row, chosen: chosen.has(row.id) })));
  // A declined unit found on disk was put there by hand; re-applying a selection must not delete it.
  if (options.applySaved) for (const row of plan) if (row.action === "remove") row.action = "unchanged";

  // 6.5. Show the diff before a single write happens, and — in a real
  // interactive session, and only when the plan actually does something —
  // require explicit consent. `blocked` rows are informational (a foreign
  // directory we already refuse to touch), not something to confirm, so they
  // do not count as "work" any more than `unchanged` does.
  if (!options.quiet) console.log(`\n${renderPlan(plan)}`);
  const hasWork = plan.some(
    (p) => p.action === "install" || p.action === "update" || p.action === "remove"
  );
  if (hasWork && isInteractive() && !options.applySaved && !options.acceptDefaults) {
    const clack = await import("@clack/prompts");
    const proceed = await clack.confirm({ message: "Apply?", initialValue: false });
    if (clack.isCancel(proceed) || proceed !== true) {
      return cancelled();
    }
  }

  // 7. Apply.
  const byId = new Map(units.map((u) => [u.id, u]));
  const failed = new Set<string>();
  for (const row of plan) {
    const unit = byId.get(row.id)!;
    try {
      if (row.action === "install" || row.action === "update") await unit.apply(ctx);
      else if (row.action === "remove") await unit.remove(ctx);
    } catch (e: any) {
      failed.add(row.id);
      if (e instanceof UnparseableConfigError) {
        const target = ctx.installed
          .map((registrar) => registrar.mcpConfigTarget?.())
          .find((candidate) => candidate?.path === e.configPath);
        manualInstructions.push(buildManualInstructions(row.label, e, target?.rejectedKeys ?? []));
      } else {
        console.warn(`Warning: ${row.action} failed for ${row.label}: ${e.message}`);
      }
    }
  }

  // 8. Persist the choice. Written AFTER applying so a crash mid-apply does not
  // record a state the disk never reached.
  //
  // `unavailable`/`foreign` rows are excluded from the id list entirely, not
  // merely kept out of `selected` — `saveSelection` derives `declined` as
  // "every id minus selected", so a row left in would land in `declined` and
  // be recorded as the user's refusal. That is durable and wrong: a unit that
  // could not be applied HERE (no Ollama, no detected host, a foreign
  // directory) was never actually offered a real choice, and must stay
  // `unseen` so it is offered again once the blocker goes away.
  // Applying a saved selection offers nothing new, so an id never seen stays unseen unless it was
  // installed (and so chosen); otherwise saveSelection would record it as declined.
  // `--new --yes` and `--new --with/--without` decide only the units they enabled or named: any
  // other new unit was never looked at, so it stays new rather than being recorded as refused.
  const selectableIds = inspected
    .filter((r) => r.state !== "unavailable" && r.state !== "foreign")
    .filter((r) => !options.applySaved || r.membership !== "unseen" || chosen.has(r.id))
    .filter((r) => decided === null || decided.has(r.id))
    .map((r) => r.id);
  const saved = options.onlyNew
    ? mergeSelection(selection, chosenIds.filter((id) => selectableIds.includes(id)), selectableIds)
    : { selected: chosenIds, allIds: selectableIds };
  await saveSelection(ctx.selectionPath, saved.selected, saved.allIds, VERSION);

  // The SessionStart self-install of the suggest hook must never undo a decline, and a unit left
  // unticked and absent produces no `remove`, so the opt-out is recorded from the final choice.
  if (selectableIds.includes("hooks:suggest") && !failed.has("hooks:suggest")) {
    const { readSuggestMarker, writeSuggestMarker } = await import("../hooks/suggest-hook.js");
    if (!chosen.has("hooks:suggest")) await writeSuggestMarker(dataDir, "opted-out");
    else if ((await readSuggestMarker(dataDir)) === null) await writeSuggestMarker(dataDir, "installed");
  }

  return buildResult(ctx, env, dataDir, plan, manualInstructions, failed);
}

/**
 * Deterministic, grouped-by-directory text for the "Skill installed in:" line.
 *
 * `installSkill` (via Task 4's `installOneSkill`) produces `written` in
 * skill-major order — every root for skill A, then every root for skill B —
 * not the dir-major order it used to. That reorder is invisible to
 * `InstallResult`'s own tests, but this is the one place it was user-visible:
 * with two or more skill target roots (Claude Code + Codex + the shared
 * `~/.agents/skills` is the normal case), the raw array interleaves
 * directories instead of grouping them. Sorting a COPY here — never
 * `result.skillTargets` itself — keeps the installer's own ordering exactly as
 * it produces it; this is a display concern only.
 *
 * `skillTargets` is now skill-major for the same reason on the setup-unit
 * path (Task 11 derives it by iterating the plan's Skills group, one unit —
 * one skill — at a time), so this sort is still load-bearing.
 */
export function formatSkillTargets(skillTargets: string[]): string {
  return [...skillTargets].sort().join(", ");
}

/**
 * Build a `SetupContext` from detection alone, with no consent step and no
 * writes — just enough to know the real unit id list.
 *
 * `execute()` needs that list before it can resolve `--with`/`--without`
 * flags via `parseUnitFlags`, and `runSetup()` builds its own context moments
 * later. Sharing this helper is what keeps the two from ever disagreeing
 * about which ids exist.
 */
export async function probeContext(options: {
  recordConnection?: { mode: "fresh" | "live"; cdpPort: number };
  routingHook?: { strict: boolean };
  worktreeHook?: { strict: boolean };
  routingConfigPath?: string;
} = {}): Promise<SetupContext> {
  const dataDir = DEFAULT_DATA_DIR;
  const registrars = await getRegistrars();
  const installed: AIToolRegistrar[] = [];
  for (const registrar of registrars) {
    if (await registrar.isInstalled()) installed.push(registrar);
  }

  return {
    dataDir,
    installed,
    serverPath: Bun.which("project-brain") ?? join(import.meta.dir, "../../src/cli.ts"),
    claudeSettingsPath: defaultClaudeSettingsPath(),
    recordConfigPath: join(dataDir, "record-config.json"),
    selectionPath: join(dataDir, "setup-selection.json"),
    skillTargetDirs: getSkillTargetDirs(installed.map((r) => r.name)),
    recordConnection: options.recordConnection ?? { mode: "fresh", cdpPort: 9222 },
    hookStrict: {
      routing: options.routingHook?.strict ?? false,
      worktree: options.worktreeHook?.strict ?? false,
    },
    skipOllama: false,
    routingConfigPath: options.routingConfigPath,
    claudeCli: (await import("../setup/claude-tui.js")).runClaudeCli,
  };
}

export interface NewUnits {
  /** Units shipped after the saved selection was written and not on disk, in checklist order. */
  units: AnnouncedUnit[];
  /** Units whose inspection did not answer in time: neither listed nor ruled out. */
  unknown: string[];
}

/**
 * What `setup --new` would offer. Inspects only the units the saved selection never saw, each
 * within `timeoutMs`. No saved selection means nothing is new (everything would be, and `setup`
 * is the answer to that); a selection that cannot be read gives null, "ask again later".
 */
export async function findNewUnits(ctx: SetupContext, timeoutMs = 1500, units?: SetupUnit[]): Promise<NewUnits | null> {
  const saved = await readSelection(ctx.selectionPath);
  if (saved.kind === "missing") return { units: [], unknown: [] };
  if (saved.kind === "unreadable") return null;
  const unseen = (units ?? allUnits(ctx)).filter((u) => membership(saved.selection, u.id) === "unseen");
  const states = await Promise.all(
    unseen.map(
      (u) =>
        new Promise<UnitState | "timeout">((resolve) => {
          const timer = setTimeout(() => resolve("timeout"), timeoutMs);
          timer.unref?.();
          u.inspect(ctx).then(
            (state) => (clearTimeout(timer), resolve(state)),
            () => (clearTimeout(timer), resolve("absent"))
          );
        })
    )
  );
  return {
    units: unseen
      .filter((_, i) => states[i] !== "timeout" && isNewUnit(states[i]!, "unseen", true))
      .map((u) => ({ id: u.id, label: u.label, description: u.description })),
    unknown: unseen.filter((_, i) => states[i] === "timeout").map((u) => u.id),
  };
}

/**
 * Computes this version's new units into the cache the prompt hook reads. Runs between sessions
 * (`maintain` at SessionEnd, and `update` after installing), never on a prompt. Skipped once a
 * complete answer for this version exists; a unit that timed out keeps it incomplete, so the next
 * run looks again. An unreadable selection writes nothing.
 */
export async function refreshWhatsNew(
  options: { dataDir?: string; version?: string; find?: () => Promise<NewUnits | null> } = {}
): Promise<void> {
  const dataDir = options.dataDir ?? DEFAULT_DATA_DIR;
  const version = options.version ?? VERSION;
  const cached = await readWhatsNewCache(dataDir);
  if (cached?.version === version && cached.unknown.length === 0) return;
  const found = await (options.find ?? (async () => findNewUnits(await probeContext())))();
  if (found) await writeWhatsNewCache(dataDir, { version, ...found });
}

/** Ids named by every `--flag=a,b` occurrence, `group:*` expanded against `ids`. */
function namedIds(args: string[], flag: string, ids: string[]): string[] {
  const named = args.filter((a) => a.startsWith(`${flag}=`)).flatMap((a) => a.slice(flag.length + 1).split(",").filter(Boolean));
  return ids.filter((id) => named.some((n) => n === id || (n.endsWith(":*") && id.startsWith(n.slice(0, -1)))));
}

export interface SetupNewDeps {
  interactive?: boolean;
  print?: (line: string) => void;
  /** Passed through to `runSetup`; tests point it at temporary paths. */
  setup?: Partial<SetupOptions>;
}

/**
 * `setup --new`: the checklist (or, without a TTY, the list) of the units new since the last run.
 * `--yes` enables the unconditionally default-on ones; `--with`/`--without` enable and decline
 * exactly what they name. Returns the exit code. Selection flags that answer for every unit
 * (`--all`, `--none`, `--no-*`) are refused: under `--new` they could switch on an opt-in unit
 * nobody named.
 */
export async function runSetupNew(args: string[], ids: string[], probe: SetupContext, deps: SetupNewDeps = {}): Promise<number> {
  const print = deps.print ?? console.log;
  const saved = await readSelection(probe.selectionPath);
  if (saved.kind === "missing") {
    print("No saved setup selection yet, so nothing is new: run `project-brain setup`.");
    return 0;
  }
  if (saved.kind === "unreadable") {
    print(`Could not read ${probe.selectionPath}: run \`project-brain setup\` to choose again.`);
    return 1;
  }

  const yes = args.includes("--yes");
  const enable = namedIds(args, "--with", ids);
  const decline = namedIds(args, "--without", ids);
  const named = enable.length > 0 || decline.length > 0;
  const broad = ["--all", "--none", "--skills", "--brain-audit"].some((f) => args.includes(f)) || args.some((a) => a.startsWith("--no-"));
  if (broad) {
    print("--new takes --with=<ids>, --without=<ids> or --yes; --all, --none and the --no-* flags answer for every unit.");
    return 1;
  }
  if (yes && named) {
    print("--new: use --yes or --with/--without, not both. --with names exactly what to enable.");
    return 1;
  }

  const interactive = deps.interactive ?? isInteractive();
  if (!yes && !named && !interactive) {
    const found = await findNewUnits(probe);
    if (!found || found.units.length === 0) print("Nothing new since your last setup.");
    else {
      print("New since your last setup, not enabled:");
      for (const u of found.units) print(`  ${u.id}  ${u.label}`);
      print("Run `project-brain setup --new` in a terminal, or pass --with=<ids> (or --yes for the on-by-default ones).");
    }
    return 0;
  }

  const result = await runSetup({
    ...deps.setup,
    onlyNew: true,
    acceptDefaults: yes,
    ...(named ? { newAnswer: { enable, decline } } : {}),
    quiet: deps.setup?.quiet ?? yes,
  });
  if (result.units.length === 0) {
    print("Nothing new since your last setup.");
    return 0;
  }
  const applied = result.units.filter((u) => u.action === "install" || u.action === "update");
  print(applied.length > 0 ? `Enabled: ${applied.map((u) => u.id).join(", ")}` : "Nothing enabled.");
  const left = result.units.filter((u) => !u.chosen && u.state === "absent" && !decline.includes(u.id));
  if ((yes || named) && left.length > 0) print(`Still new, not enabled: ${left.map((u) => u.id).join(", ")}`);
  const ignored = [...enable, ...decline].filter((id) => !result.units.some((u) => u.id === id));
  if (ignored.length > 0) print(`Not new, left as they are: ${ignored.join(", ")}`);
  for (const instructions of result.manualInstructions) print(`\nManual setup needed:\n${instructions}`);
  return 0;
}

/** CLI entry point for the setup command. */
export async function execute(args: string[]): Promise<void> {
  if (args.includes("--apply-saved")) {
    await executeApplySaved();
    return;
  }

  const recordConnection = parseRecordConnectionFlag(args);
  const routingHook = parseRoutingHookFlag(args);
  const worktreeHook = parseWorktreeHookFlag(args);
  const rerankerToken = parseRerankerTokenFlag(args);
  const concept = parseConceptProviderFlag(args);
  if (concept.error) {
    console.error(concept.error);
    process.exit(1);
    return;
  }

  // The id list needs a context, and a context needs detection — so this runs
  // a detection-only pass first. Cheap: `isInstalled()` is a file stat per host.
  const probe = await probeContext({ recordConnection, routingHook, worktreeHook });
  const ids = allUnits(probe).map((u) => u.id);

  const units = parseUnitFlags(args, ids);
  if (units.mode === undefined) {
    console.error(units.error);
    process.exit(1);
    return;
  }

  if (args.includes("--new")) {
    const code = await runSetupNew(args, ids, probe);
    if (code !== 0) process.exitCode = code;
    return;
  }

  // The header the spec promises: version, detected hosts, and where the
  // selection lives — with its `updatedAt`/`binaryVersion` when a prior run
  // left one. Both fields are written on every `saveSelection` call and, until
  // now, read by nothing.
  const priorSelection = await loadSelection(probe.selectionPath);
  console.log(`project-brain setup ${VERSION}`);
  console.log(
    `Detected: ${
      probe.installed.length > 0 ? probe.installed.map((r) => r.name).join(", ") : "none"
    }`
  );
  console.log(
    `Selection: ${probe.selectionPath}` +
      (priorSelection
        ? ` (last run ${priorSelection.updatedAt.slice(0, 10)}, v${priorSelection.binaryVersion})`
        : "")
  );

  const result = await runSetup({
    recordConnection,
    routingHook,
    worktreeHook,
    units,
    rerankerToken,
    conceptProvider: concept.provider,
  });

  console.log(`Environment:`);
  console.log(`  Bun: ${result.env.bun}`);
  console.log(`  Platform: ${result.env.platform} (${result.env.arch})`);
  console.log(
    `  Ollama: ${result.env.ollama.available ? "available" : "not found"}`
  );
  console.log(`  Data dir: ${result.dataDir}`);

  console.log(`\nAI Tools:`);
  for (const tool of result.env.aiTools) {
    const status = tool.installed ? "✓" : "✗";
    console.log(`  ${status} ${tool.name}`);
  }

  if (result.registeredTools.length > 0) {
    console.log(`\nRegistered in: ${result.registeredTools.join(", ")}`);
  }

  if (result.skillTargets.length === 0) {
    // Reported unconditionally: "nothing about skills" used to be the output
    // for both "you declined" and "detection failed", which is the whole
    // reason a broken install could go unnoticed.
    console.log(`\nSkills: none installed.`);
  }

  if (result.skillTargets.length > 0) {
    console.log(`\nSkill installed in: ${formatSkillTargets(result.skillTargets)}`);
  }

  if (result.routingHooks.installed) {
    console.log(
      `\nModel-routing hooks: SessionStart reminder installed${
        result.routingHooks.strict ? ", PreToolUse guard enforcing" : ""
      }.`
    );
  }

  if (result.worktreeHooks.installed) {
    console.log(
      "\nWorktree hooks: SessionStart identity + WorktreeRemove index cleanup installed" +
        (result.worktreeHooks.strict ? ", PreToolUse spawn guard enforcing" : "") +
        "."
    );
  }

  console.log(
    `\nbrain-record connection: ${result.recordConnection.mode}` +
      (result.recordConnection.mode === "live"
        ? " (your logged-in Chrome via chrome://inspect — full browser control)"
        : " (fresh, logged-out Chrome profile)") +
      `, CDP port ${result.recordConnection.cdpPort}.`
  );

  const { resolveConceptSettings, CONCEPT_PROVIDER_DISCLOSURE } = await import("../llm/concept-provider.js");
  const conceptSettings = resolveConceptSettings({ dataDir: result.dataDir });
  console.log(
    "invalid" in conceptSettings
      ? `\nModule docs backend: unusable (${conceptSettings.invalid}); conceptualize sends nothing until it is fixed with --concept-provider.`
      : `\nModule docs backend: ${conceptSettings.provider} (${conceptSettings.model}); ` +
          `what leaves the machine: ${CONCEPT_PROVIDER_DISCLOSURE[conceptSettings.provider]}. Change it with --concept-provider.`
  );

  if (result.manualInstructions.length > 0) {
    console.log(`\nManual setup needed:`);
    for (const instructions of result.manualInstructions) {
      console.log(`\n${instructions}`);
    }
  }

  console.log(`\nSelection saved to ${result.selectionPath}`);

  console.log("\nSetup complete. Run `project-brain init` in a project.");
}

/** What `update` runs on the freshly installed binary: the saved selection, re-applied quietly. */
async function executeApplySaved(): Promise<void> {
  const result = await runSetup({ applySaved: true, quiet: true });
  const changed = result.units.filter((u) => u.action === "install" || u.action === "update");
  console.log(
    changed.length > 0
      ? `Refreshed ${changed.length} setup unit(s): ${changed.map((u) => u.id).join(", ")}`
      : "Setup is already current for this version."
  );
  if (result.manualInstructions.length > 0) {
    console.log(`Manual setup needed:\n${result.manualInstructions.join("\n\n")}`);
  }
  // The new binary's what's-new list, ready before the next prompt reads it.
  await refreshWhatsNew().catch(() => {});
}
