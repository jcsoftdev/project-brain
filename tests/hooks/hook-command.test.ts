import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, lstat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hasBareHookCommand,
  installedHookCommand,
  SUGGEST_COMMAND,
  upsertRoutingHooks,
  upsertWorktreeHooks,
  withRefreshedHookCommands,
} from "../../src/hooks/claude-settings.js";
import { hookCommand } from "../../src/hooks/hook-command.js";
import { refreshHookCommands } from "../../src/hooks/refresh-hooks.js";
import { guidanceUnits, type SetupContext } from "../../src/setup/units.js";

const ROUTING = "project-brain routing-rules";
const GUARD = "project-brain arch-guard";
const posixOnly = describe.skipIf(process.platform === "win32");

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pb-hook-command-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const hook = (command: string) => ({ hooks: [{ type: "command", command }] });
const commandsIn = (settings: any): string[] =>
  Object.values(settings.hooks).flatMap((groups: any) => groups.flatMap((g: any) => g.hooks.map((h: any) => h.command)));

posixOnly("an installed hook command under /bin/sh with a bare PATH", () => {
  async function installFake(body: string): Promise<void> {
    const bin = join(dir, ".local", "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "project-brain"), `#!/bin/sh\n${body}\n`);
    await chmod(join(bin, "project-brain"), 0o755);
  }

  function run(command: string, stdin = "") {
    const sandboxed = command.replace(/(?:\/opt\/homebrew|\/usr\/local|\/home\/linuxbrew\/\.linuxbrew)\/bin:/g, "");
    const result = Bun.spawnSync(["/bin/sh", "-c", sandboxed], {
      env: { HOME: dir, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      stdin: new TextEncoder().encode(stdin),
    });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
  }

  it("finds the program outside PATH and passes it the arguments and stdin", async () => {
    await installFake('echo "args:$*"; cat');
    expect(run(installedHookCommand(ROUTING), "payload")).toEqual({ code: 0, out: "args:routing-rules\npayload", err: "" });
  });

  it("keeps a guard's blocking exit code and message", async () => {
    await installFake("echo blocked >&2; exit 2");
    expect(run(installedHookCommand(GUARD))).toEqual({ code: 2, out: "", err: "blocked\n" });
  });

  it("still hides a failing suggestion hook", async () => {
    await installFake("echo unknown >&2; exit 1");
    expect(run(installedHookCommand(SUGGEST_COMMAND))).toEqual({ code: 0, out: "", err: "" });
  });

  it("exits 0 in silence when the program is missing", () => {
    for (const command of [GUARD, SUGGEST_COMMAND]) {
      expect(run(installedHookCommand(command))).toEqual({ code: 0, out: "", err: "" });
    }
  });

  it("says once per session start that the guards are off when the program is missing", () => {
    const { code, out, err } = run(installedHookCommand(ROUTING));
    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(JSON.parse(out).systemMessage).toContain("not installed");
  });
});

describe("hookCommand", () => {
  it("stays bare on Windows, where the hook shell may not be POSIX", () => {
    expect(hookCommand(GUARD, { platform: "win32" })).toBe(GUARD);
  });
});

posixOnly("upgrading bare commands", () => {
  const bare = {
    model: "opus",
    hooks: {
      SessionStart: [hook(ROUTING), hook("project-brain worktree-hook session"), hook("project-brain my-own --thing")],
      PreToolUse: [{ matcher: "Task|Agent", ...hook("project-brain worktree-guard") }, hook(`cd /x && ${GUARD}`), { hooks: [{ type: "prompt", prompt: "p" }] }],
    },
  };
  const upgraded = {
    model: "opus",
    hooks: {
      SessionStart: [
        hook(installedHookCommand(ROUTING)),
        hook(installedHookCommand("project-brain worktree-hook session")),
        hook("project-brain my-own --thing"),
      ],
      PreToolUse: [
        { matcher: "Task|Agent", ...hook(installedHookCommand("project-brain worktree-guard")) },
        hook(`cd /x && ${GUARD}`),
        { hooks: [{ type: "prompt", prompt: "p" }] },
      ],
    },
  };

  it("replaces only the exact commands setup wrote, without touching its input", () => {
    const before = structuredClone(bare);
    expect(withRefreshedHookCommands(bare)).toEqual(upgraded);
    expect(bare).toEqual(before);
    expect(withRefreshedHookCommands(upgraded)).toBeNull();
  });

  it("does not duplicate hooks when setup runs over an old install", () => {
    const old = { hooks: { SessionStart: [hook(ROUTING)], PreToolUse: [hook("project-brain routing-guard")] } };
    const next = upsertWorktreeHooks(upsertRoutingHooks(old, { strict: true }));
    expect(commandsIn(next).filter((c) => c.includes("routing-"))).toEqual([
      installedHookCommand(ROUTING),
      installedHookCommand("project-brain routing-guard"),
    ]);
  });

  it("makes the setup unit stale until it is applied", async () => {
    const claudeSettingsPath = join(dir, "settings.json");
    const ctx = { claudeSettingsPath, dataDir: dir, hookStrict: { routing: false, worktree: false } } as unknown as SetupContext;
    const unit = guidanceUnits().find(({ id }) => id === "hooks:arch-guard")!;
    await writeFile(claudeSettingsPath, JSON.stringify({ hooks: { PreToolUse: [hook(GUARD)] } }));

    expect(await unit.inspect(ctx)).toBe("stale");
    await unit.apply(ctx);
    expect(await unit.inspect(ctx)).toBe("current");
  });

  describe("refreshHookCommands", () => {
    let settingsPath: string;
    let projectSettings: string;
    const context = { hooks: { UserPromptSubmit: [hook("project-brain search --stdin")] } };
    const read = async (path: string) => JSON.parse(await readFile(path, "utf8"));

    beforeEach(async () => {
      settingsPath = join(dir, "settings.json");
      projectSettings = join(dir, "project", ".claude", "settings.json");
      await mkdir(join(dir, "project", ".claude"), { recursive: true });
      await writeFile(settingsPath, JSON.stringify(bare));
      await writeFile(projectSettings, JSON.stringify(context));
    });

    it("updates the user's and the project's settings once", async () => {
      const options = { settingsPath, projectDir: join(dir, "project") };
      expect(await refreshHookCommands(options)).toEqual([settingsPath, projectSettings]);
      expect(await read(settingsPath)).toEqual(upgraded);
      expect(hasBareHookCommand(await read(projectSettings))).toBe(false);

      const text = await readFile(settingsPath, "utf8");
      expect(await refreshHookCommands(options)).toEqual([]);
      expect(await readFile(settingsPath, "utf8")).toBe(text);
    });

    it("leaves project settings that git tracks", async () => {
      const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: join(dir, "project") });
      git("init", "-q");
      git("add", "-f", ".claude/settings.json");
      expect(await refreshHookCommands({ settingsPath, projectDir: join(dir, "project") })).toEqual([settingsPath]);
      expect(await read(projectSettings)).toEqual(context);
    });

    it("writes through a symlinked settings file", async () => {
      const link = join(dir, "link.json");
      await symlink(settingsPath, link);
      await refreshHookCommands({ settingsPath: link, projectDir: dir });
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect(await read(settingsPath)).toEqual(upgraded);
    });

    it("leaves malformed or missing settings alone", async () => {
      await writeFile(settingsPath, "{ not json");
      expect(await refreshHookCommands({ settingsPath, projectDir: join(dir, "absent") })).toEqual([]);
      expect(await readFile(settingsPath, "utf8")).toBe("{ not json");
    });

    it.each([
      ["updates them at startup from an installed build", "1", true],
      ["never updates them from a source checkout", "", false],
    ])("the CLI %s", async (_name, force, updated) => {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/cli.ts"), "--help"], {
        cwd: join(dir, "project"),
        env: {
          ...process.env,
          HOME: dir,
          BRAIN_CLAUDE_SETTINGS: settingsPath,
          BRAIN_NO_UPDATE_CHECK: "1",
          BRAIN_NO_SKILL_REFRESH: "1",
          BRAIN_NO_MOD_REFRESH: "1",
          BRAIN_NO_CONFIG_REPAIR: "",
          BRAIN_FORCE_SKILL_REFRESH: force,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = await new Response(proc.stdout).text();
      await proc.exited;
      expect(stdout).not.toContain("updated the hook commands");
      expect(hasBareHookCommand(await read(settingsPath))).toBe(!updated);
    }, 30_000);
  });
});
