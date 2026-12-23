import { describe, it, expect } from "bun:test";
import { join } from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { SetupContext } from "../../src/setup/units.js";
import type { AIToolRegistrar } from "../../src/registrars/types.js";
import { installedHookCommand } from "../../src/hooks/claude-settings.js";

async function context(): Promise<SetupContext> {
  const dir = await mkdtemp(join(tmpdir(), "pb-guidance-"));
  return {
    dataDir: join(dir, "data"),
    installed: [],
    serverPath: "/usr/local/bin/project-brain",
    claudeSettingsPath: join(dir, "settings.json"),
    recordConfigPath: join(dir, "record-config.json"),
    selectionPath: join(dir, "setup-selection.json"),
    skillTargetDirs: [join(dir, "skills")],
    recordConnection: { mode: "fresh", cdpPort: 9222 },
    hookStrict: { routing: false, worktree: false },
    skipOllama: true,
    routingConfigPath: join(dir, "model-routing.json"),
  };
}

describe("suggest hook unit", () => {
  it("installs the global hook with a marker, and records an opt-out when removed", async () => {
    const { guidanceUnits } = await import("../../src/setup/units.js");
    const { readSuggestMarker } = await import("../../src/hooks/suggest-hook.js");
    const unit = guidanceUnits().find((u) => u.id === "hooks:suggest")!;
    const ctx = await context();

    expect(unit.defaultSelected).toBe(true);
    expect(await unit.inspect(ctx)).toBe("absent");

    await unit.apply(ctx);
    expect(await unit.inspect(ctx)).toBe("current");
    expect(await readSuggestMarker(ctx.dataDir)).toBe("installed");

    await unit.remove(ctx);
    expect(await unit.inspect(ctx)).toBe("absent");
    expect(await readSuggestMarker(ctx.dataDir)).toBe("opted-out");
  });
});

describe("worktree sweep hook unit", () => {
  it("is on by default, installs a SessionEnd sweep, and opts out cleanly", async () => {
    const { guidanceUnits } = await import("../../src/setup/units.js");
    const unit = guidanceUnits().find((u) => u.id === "hooks:worktree-sweep")!;
    const ctx = await context();

    expect(unit.defaultSelected).toBe(true);
    expect(await unit.inspect(ctx)).toBe("absent");

    await unit.apply(ctx);
    expect(await unit.inspect(ctx)).toBe("current");
    const settings = JSON.parse(await Bun.file(ctx.claudeSettingsPath).text());
    expect(settings.hooks.SessionEnd[0].hooks[0]).toEqual({
      type: "command",
      command: installedHookCommand("project-brain worktree sweep --yes --quiet"),
      timeout: 20,
    });

    await unit.remove(ctx);
    expect(await unit.inspect(ctx)).toBe("absent");
  });

  it("leaves the other worktree hooks and foreign SessionEnd hooks alone, in both directions", async () => {
    const { upsertWorktreeSweepHook, removeWorktreeSweepHook, upsertWorktreeHooks } = await import(
      "../../src/hooks/claude-settings.js"
    );
    const foreign = { hooks: { SessionEnd: [{ hooks: [{ type: "command", command: "other-tool" }] }] } };
    const both = upsertWorktreeSweepHook(upsertWorktreeHooks(foreign)) as any;
    expect(both.hooks.SessionEnd).toHaveLength(2);
    expect(both.hooks.WorktreeRemove).toBeDefined();
    expect(upsertWorktreeSweepHook(both)).toEqual(both);

    const removed = removeWorktreeSweepHook(both) as any;
    expect(removed.hooks.SessionEnd).toEqual(foreign.hooks.SessionEnd);
    expect(removed.hooks.WorktreeRemove).toBeDefined();
  });
});

describe("index maintenance hook unit", () => {
  it("is on by default, installs a detached SessionEnd maintenance run, and opts out cleanly", async () => {
    const { guidanceUnits } = await import("../../src/setup/units.js");
    const unit = guidanceUnits().find((u) => u.id === "hooks:index-maintenance")!;
    const ctx = await context();

    expect(unit.defaultSelected).toBe(true);
    expect(await unit.inspect(ctx)).toBe("absent");

    await unit.apply(ctx);
    expect(await unit.inspect(ctx)).toBe("current");
    const settings = JSON.parse(await Bun.file(ctx.claudeSettingsPath).text());
    expect(settings.hooks.SessionEnd[0].hooks[0]).toEqual({
      type: "command",
      command: installedHookCommand("project-brain maintain --quiet --background"),
      timeout: 5,
    });

    await unit.remove(ctx);
    expect(await unit.inspect(ctx)).toBe("absent");
  });

  it("coexists with the worktree sweep hook and foreign SessionEnd hooks", async () => {
    const { upsertMaintenanceHook, removeMaintenanceHook, upsertWorktreeSweepHook } = await import(
      "../../src/hooks/claude-settings.js"
    );
    const foreign = { hooks: { SessionEnd: [{ hooks: [{ type: "command", command: "other-tool" }] }] } };
    const both = upsertMaintenanceHook(upsertWorktreeSweepHook(foreign)) as any;
    expect(both.hooks.SessionEnd).toHaveLength(3);
    expect(upsertMaintenanceHook(both)).toEqual(both);

    const removed = removeMaintenanceHook(both) as any;
    expect(removed.hooks.SessionEnd).toHaveLength(2);
  });
});

describe("guidance units", () => {
  it("declares every guidance unit selected by default except the report-contract rewrite, the skills gate, build turns and commit-check, which defaults on only with a token", async () => {
    const { guidanceUnits } = await import("../../src/setup/units.js");
    const ids = guidanceUnits().map((u) => u.id).sort();

    expect(ids).toEqual([
      "guidance:model-routing",
      "hooks:arch-guard",
      "hooks:browser-route",
      "hooks:build-turn",
      "hooks:commit-check",
      "hooks:index-maintenance",
      "hooks:profile-sync",
      "hooks:report-contract",
      "hooks:routing",
      "hooks:scoped-tests",
      "hooks:session-title",
      "hooks:skill-gate",
      "hooks:style-guard",
      "hooks:suggest",
      "hooks:worktree",
      "hooks:worktree-sweep",
    ]);
    const optIn = guidanceUnits().filter((u) => !u.defaultSelected).map((u) => u.id);
    expect(optIn).toEqual(["hooks:report-contract", "hooks:skill-gate", "hooks:commit-check", "hooks:build-turn"]);
  });

  it("report-contract hook goes absent -> current -> absent and keeps the routing guard beside it", async () => {
    const { guidanceUnits } = await import("../../src/setup/units.js");
    const ctx = await context();
    await Bun.write(
      ctx.claudeSettingsPath,
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Task|Agent", hooks: [{ type: "command", command: "project-brain routing-guard" }] }] } })
    );
    const unit = guidanceUnits().find((u) => u.id === "hooks:report-contract")!;

    expect(await unit.inspect(ctx)).toBe("absent");
    await unit.apply(ctx);
    await unit.apply(ctx);
    expect(await unit.inspect(ctx)).toBe("current");
    const applied = JSON.parse(await readFile(ctx.claudeSettingsPath, "utf8"));
    expect(applied.hooks.PreToolUse).toHaveLength(2);

    await unit.remove(ctx);
    expect(await unit.inspect(ctx)).toBe("absent");
    const removed = JSON.parse(await readFile(ctx.claudeSettingsPath, "utf8"));
    expect(removed.hooks.PreToolUse).toHaveLength(1);
  });
});

describe("hook units", () => {
  it("routing hooks go absent -> current -> absent", async () => {
    const { guidanceUnits } = await import("../../src/setup/units.js");
    const ctx = await context();
    const unit = guidanceUnits().find((u) => u.id === "hooks:routing")!;

    expect(await unit.inspect(ctx)).toBe("absent");
    await unit.apply(ctx);
    expect(await unit.inspect(ctx)).toBe("current");
    await unit.remove(ctx);
    expect(await unit.inspect(ctx)).toBe("absent");

    await rm(ctx.claudeSettingsPath, { force: true });
  });

  it("removing the routing hooks leaves the worktree hooks installed", async () => {
    const { guidanceUnits } = await import("../../src/setup/units.js");
    const ctx = await context();
    const routing = guidanceUnits().find((u) => u.id === "hooks:routing")!;
    const worktree = guidanceUnits().find((u) => u.id === "hooks:worktree")!;

    await routing.apply(ctx);
    await worktree.apply(ctx);
    await routing.remove(ctx);

    expect(await routing.inspect(ctx)).toBe("absent");
    expect(await worktree.inspect(ctx)).toBe("current");

    await rm(ctx.claudeSettingsPath, { force: true });
  });

  it("refuses to touch a settings.json that is not valid JSON", async () => {
    const { guidanceUnits } = await import("../../src/setup/units.js");
    const ctx = await context();
    await Bun.write(ctx.claudeSettingsPath, "{ this is not json");
    const unit = guidanceUnits().find((u) => u.id === "hooks:worktree")!;

    expect(await unit.inspect(ctx)).toBe("foreign");
    await unit.apply(ctx);
    expect(await Bun.file(ctx.claudeSettingsPath).text()).toBe("{ this is not json");

    await rm(ctx.claudeSettingsPath, { force: true });
  });

  it("honours the strict flag from the context", async () => {
    const { guidanceUnits } = await import("../../src/setup/units.js");
    const ctx = await context();
    ctx.hookStrict.worktree = true;
    const unit = guidanceUnits().find((u) => u.id === "hooks:worktree")!;

    await unit.apply(ctx);
    const settings = JSON.parse(await Bun.file(ctx.claudeSettingsPath).text());

    expect(JSON.stringify(settings)).toContain("project-brain worktree-guard");

    await rm(ctx.claudeSettingsPath, { force: true });
  });
});

describe("guidance:model-routing apply", () => {
  it("reads routingConfigPath instead of the real homedir config", async () => {
    const { guidanceUnits } = await import("../../src/setup/units.js");
    const ctx = await context();

    // A value no built-in default could produce, so a hit proves the temp
    // file was actually consulted rather than the homedir default.
    await Bun.write(
      ctx.routingConfigPath!,
      JSON.stringify({ models: { claude: { fast: "test-distinguishable-model-12345" } } })
    );

    let written: string | null = null;
    const fakeRegistrar: AIToolRegistrar = {
      name: "FakeHost",
      routing: {
        hostKey: "claude",
        mechanism: "per-spawn",
        howToApply: "pass `model`",
        labelField: null,
        models: { fast: null, balanced: null, deep: null },
      },
      async isInstalled() {
        return true;
      },
      async register() {},
      async writeRules() {},
      async writeModelRouting(content: string) {
        written = content;
      },
      async writtenRoutingVersion() {
        return null;
      },
    };
    ctx.installed = [fakeRegistrar];

    const unit = guidanceUnits().find((u) => u.id === "guidance:model-routing")!;
    await unit.apply(ctx);

    expect(written).not.toBeNull();
    expect(written!).toContain("test-distinguishable-model-12345");

    await rm(ctx.claudeSettingsPath, { force: true });
  });
});
