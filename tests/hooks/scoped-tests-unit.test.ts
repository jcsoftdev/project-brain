import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findNewUnits, runSetup, type SetupOptions } from "../../src/commands/setup.js";
import { installedHookCommand, removeScopedTestsHook, upsertBuildTurnHook, upsertScopedTestsHook } from "../../src/hooks/claude-settings.js";
import { allUnits, guidanceUnits, type SetupContext } from "../../src/setup/units.js";

const UNIT = "hooks:scoped-tests";
const HOOK = { matcher: "Bash", hooks: [{ type: "command", command: installedHookCommand("project-brain scoped-tests"), timeout: 5 }] };
const FOREIGN = {
  permissions: { allow: ["Bash(cargo test:*)"] },
  hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "mine" }] }] },
};

describe("scoped-tests hook settings", () => {
  it("installs once beside foreign hooks and build turns, and removes only its own", () => {
    const beside = upsertBuildTurnHook(FOREIGN) as { hooks: { PreToolUse: unknown[] } };
    const installed = upsertScopedTestsHook(beside) as { hooks: { PreToolUse: unknown[] } };
    expect(installed.hooks.PreToolUse).toEqual([...beside.hooks.PreToolUse, HOOK]);
    expect(upsertScopedTestsHook(installed)).toEqual(installed);
    expect(removeScopedTestsHook(installed)).toEqual(beside);
  });
});

describe("hooks:scoped-tests unit", () => {
  let dir: string;
  let ctx: SetupContext;
  let options: Partial<SetupOptions>;
  const settings = async () => JSON.parse(await readFile(ctx.claudeSettingsPath, "utf8"));
  const unit = guidanceUnits().find(({ id }) => id === UNIT)!;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-scoped-unit-"));
    const dataDir = join(dir, "data");
    await mkdir(dataDir, { recursive: true });
    ctx = {
      dataDir,
      installed: [],
      selectionPath: join(dataDir, "setup-selection.json"),
      claudeSettingsPath: join(dir, "settings.json"),
      routingConfigPath: join(dir, "model-routing.json"),
      skillTargetDirs: [],
      hookStrict: { routing: false, worktree: false },
    } as unknown as SetupContext;
    options = {
      dataDir,
      skipOllama: true,
      registrars: [],
      skillTargetDirs: [],
      claudeSettingsPath: ctx.claudeSettingsPath,
      routingConfigPath: ctx.routingConfigPath,
      selectionPath: ctx.selectionPath,
      quiet: true,
    };
    await writeFile(ctx.claudeSettingsPath, JSON.stringify(FOREIGN));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const answeredBeforeItShipped = () =>
    writeFile(
      ctx.selectionPath,
      JSON.stringify({
        version: 1,
        updatedAt: "",
        binaryVersion: "0.54.0",
        selected: [],
        declined: allUnits(ctx).map(({ id }) => id).filter((id) => id !== UNIT),
      }),
    );

  it("is on by default, without depending on the machine", () => {
    expect(unit.defaultSelected).toBe(true);
    expect(unit.defaultWhen).toBeUndefined();
  });

  it("is announced to an existing install, and setup --new --yes installs it", async () => {
    await answeredBeforeItShipped();
    expect((await findNewUnits(ctx))?.units.map(({ id }) => id)).toEqual([UNIT]);
    await runSetup({ ...options, onlyNew: true, acceptDefaults: true });
    expect(await settings()).toEqual({ ...FOREIGN, hooks: { PreToolUse: [...FOREIGN.hooks.PreToolUse, HOOK] } });
    expect((await findNewUnits(ctx))?.units).toEqual([]);
  });

  it("installs by name, changes nothing on a second run, and leaves foreign entries when unticked", async () => {
    const named = { ...options, units: { mode: "explicit" as const, selected: [UNIT] } };
    await runSetup(named);
    const once = await settings();
    expect(once.hooks.PreToolUse).toContainEqual(HOOK);
    await runSetup(named);
    expect(await settings()).toEqual(once);
    await runSetup({ ...options, units: { mode: "explicit", selected: [] } });
    expect(await settings()).toEqual(FOREIGN);
  });
});
