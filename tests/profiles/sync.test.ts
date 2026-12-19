import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, lstatSync, readlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installedHookCommand } from "../../src/hooks/claude-settings.js";
import { discoverProfiles, mergeProfileSettings, OPT_OUT_FILE, settingsDrift, syncProfile } from "../../src/profiles/sync.js";
import { installMissingPlugins, marketplaceArgument } from "../../src/profiles/plugins.js";

let home: string;
let baseDir: string;
let profileDir: string;
const paths = () => ({ baseDir, baseClaudeJson: join(home, ".claude.json"), profileDir });
const read = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const write = async (path: string, value: unknown) => {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2));
};

const BASE = {
  theme: "custom:jterm",
  enabledPlugins: { "kanbai@kanbai": true },
  permissions: { allow: ["Bash(rg:*)"], deny: ["Bash(rm -rf /)"], defaultMode: "auto" },
  hooks: { SessionStart: [{ hooks: [{ type: "command", command: "base-start" }] }] },
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pb-profile-"));
  baseDir = join(home, ".claude");
  profileDir = join(home, ".claude-work");
  await write(join(baseDir, "settings.json"), BASE);
  await write(join(home, ".claude.json"), { mcpServers: { context7: { command: "ctx" } } });
});
afterEach(() => rm(home, { recursive: true, force: true }));

describe("mergeProfileSettings", () => {
  it("overrides scalars, merges plugin maps and unions permission lists and hook groups", () => {
    const merged = mergeProfileSettings(BASE, {
      theme: "dark",
      enabledPlugins: { "creai@creai": true },
      permissions: { deny: ["Read(.env)"] },
      hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "block-push" }] }] },
    });
    expect(merged.theme).toBe("dark");
    expect(merged.enabledPlugins).toEqual({ "kanbai@kanbai": true, "creai@creai": true });
    expect(merged.permissions).toEqual({ allow: ["Bash(rg:*)"], deny: ["Bash(rm -rf /)", "Read(.env)"], defaultMode: "auto" });
    expect(Object.keys(merged.hooks as object)).toEqual(["SessionStart", "PreToolUse"]);
  });
});

describe("settingsDrift", () => {
  it("keeps only what differs from the reference", () => {
    const current = mergeProfileSettings(BASE, { statusLine: { type: "command", command: "s" }, permissions: { allow: ["Bash(axis:*)"] } });
    expect(settingsDrift(current, BASE)).toEqual({
      statusLine: { type: "command", command: "s" },
      permissions: { allow: ["Bash(axis:*)"] },
    });
  });
});

describe("syncProfile", () => {
  it.each([
    ["in the profile's settings", "settings.json"],
    ["saved in its overlay", "profile.json"],
  ])("does not duplicate a hook whose old command is still %s", async (_where, file) => {
    const guard = "project-brain arch-guard";
    const group = (command: string) => ({ PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command }] }] });
    await write(join(baseDir, "settings.json"), { hooks: group(installedHookCommand(guard)) });
    await write(join(profileDir, "settings.json"), { hooks: group(guard) });
    await write(join(profileDir, file), { hooks: group(guard) });

    await syncProfile(paths());
    await syncProfile(paths());

    expect((await read(join(profileDir, "settings.json"))).hooks).toEqual(group(installedHookCommand(guard)));
  });

  it("bootstraps an existing profile: its own changes move to profile.json and the base fills the rest", async () => {
    await write(join(profileDir, "settings.json"), { theme: "dark", enabledPlugins: { "creai@creai": true } });
    await write(join(profileDir, ".claude.json"), { oauthAccount: { emailAddress: "x" }, mcpServers: { deepwiki: { url: "d" } } });

    const report = await syncProfile(paths());

    expect(await read(join(profileDir, "profile.json"))).toEqual({ theme: "dark", enabledPlugins: { "creai@creai": true } });
    const settings = await read(join(profileDir, "settings.json"));
    expect(settings.theme).toBe("dark");
    expect(settings.enabledPlugins).toEqual({ "kanbai@kanbai": true, "creai@creai": true });
    expect(settings.hooks).toEqual(BASE.hooks);
    const claudeJson = await read(join(profileDir, ".claude.json"));
    expect(claudeJson.oauthAccount).toEqual({ emailAddress: "x" });
    expect(Object.keys(claudeJson.mcpServers)).toEqual(["deepwiki", "context7"]);
    expect(report.missingPlugins).toEqual(["kanbai@kanbai", "creai@creai"]);
  });

  it("carries a later base change into the profile without pinning the old base value", async () => {
    await write(join(profileDir, "settings.json"), { theme: "dark" });
    await syncProfile(paths());
    await write(join(baseDir, "settings.json"), { ...BASE, model: "opus" });

    const report = await syncProfile(paths());

    expect(report.absorbed).toEqual([]);
    expect(await read(join(profileDir, "profile.json"))).toEqual({ theme: "dark" });
    expect((await read(join(profileDir, "settings.json"))).model).toBe("opus");
  });

  it("moves an edit Claude Code made in the profile's settings.json into profile.json", async () => {
    await syncProfile(paths());
    const settings = await read(join(profileDir, "settings.json"));
    settings.permissions.allow.push("Bash(axis list:*)");
    await write(join(profileDir, "settings.json"), settings);

    const report = await syncProfile(paths());

    expect(report.absorbed).toEqual(["permissions"]);
    expect(await read(join(profileDir, "profile.json"))).toEqual({ permissions: { allow: ["Bash(axis list:*)"] } });
    expect((await read(join(profileDir, "settings.json"))).permissions.allow).toEqual(["Bash(rg:*)", "Bash(axis list:*)"]);
  });

  it("is idempotent once in step", async () => {
    await syncProfile(paths());
    const again = await syncProfile(paths());
    expect(again.settingsWritten).toBe(false);
    expect(again.absorbed).toEqual([]);
  });

  it("links shared entries the profile lacks and leaves its own alone", async () => {
    await write(join(baseDir, "skills", "a.json"), {});
    await writeFile(join(baseDir, "CLAUDE.md"), "base");
    await mkdir(profileDir, { recursive: true });
    await writeFile(join(profileDir, "CLAUDE.md"), "own");

    const report = await syncProfile(paths());

    expect(report.linked).toEqual(["skills"]);
    expect(readlinkSync(join(profileDir, "skills"))).toBe(join(baseDir, "skills"));
    expect(lstatSync(join(profileDir, "CLAUDE.md")).isSymbolicLink()).toBe(false);
  });

  it("skips the base profile and an opted-out one", async () => {
    expect((await syncProfile({ ...paths(), profileDir: baseDir })).skipped).toBe("is-base");
    await mkdir(profileDir, { recursive: true });
    await writeFile(join(profileDir, OPT_OUT_FILE), "");
    expect((await syncProfile(paths())).skipped).toBe("opted-out");
    expect(existsSync(join(profileDir, "settings.json"))).toBe(false);
  });

  it("keeps a profile's own MCP server and updates one it copied when the base changes", async () => {
    await write(join(home, ".claude.json"), { mcpServers: { context7: { command: "ctx" }, github: { url: "base" } } });
    await write(join(profileDir, ".claude.json"), { mcpServers: { github: { url: "work-token" } } });
    await syncProfile(paths());
    await write(join(home, ".claude.json"), { mcpServers: { context7: { command: "ctx2" }, github: { url: "base2" } } });

    const report = await syncProfile(paths());

    expect(report.mcpAdded).toEqual(["context7"]);
    expect((await read(join(profileDir, ".claude.json"))).mcpServers).toEqual({ github: { url: "work-token" }, context7: { command: "ctx2" } });
  });

  it("writes nothing when the profile's .claude.json is unparseable, so no base value gets pinned", async () => {
    await write(join(profileDir, "settings.json"), { theme: "dark" });
    await syncProfile(paths());
    await write(join(baseDir, "settings.json"), { ...BASE, model: "opus" });
    await writeFile(join(profileDir, ".claude.json"), "{ half-written");

    await expect(syncProfile(paths())).rejects.toThrow();
    await write(join(profileDir, ".claude.json"), {});
    await syncProfile(paths());

    expect(await read(join(profileDir, "profile.json"))).toEqual({ theme: "dark" });
  });

  it("does not run the same hook twice when only its timeout differs", async () => {
    const tweaked = { SessionStart: [{ hooks: [{ type: "command", command: "base-start", timeout: 30 }] }] };
    await write(join(profileDir, "settings.json"), { ...BASE, hooks: tweaked });

    await syncProfile(paths());

    expect((await read(join(profileDir, "settings.json"))).hooks.SessionStart).toHaveLength(1);
  });

  it("asks for a missing plugin at most once a day", async () => {
    const first = await syncProfile(paths(), new Date("2026-12-03T10:00:00Z"));
    const sameDay = await syncProfile(paths(), new Date("2026-12-03T18:00:00Z"));
    const nextDay = await syncProfile(paths(), new Date("2026-12-04T11:00:00Z"));
    expect(first.missingPlugins).toEqual(["kanbai@kanbai"]);
    expect(sameDay.missingPlugins).toEqual([]);
    expect(nextDay.missingPlugins).toEqual(["kanbai@kanbai"]);
  });

  it("never rewrites an unparseable settings.json", async () => {
    await mkdir(profileDir, { recursive: true });
    await writeFile(join(profileDir, "settings.json"), "{ broken");
    await expect(syncProfile(paths())).rejects.toThrow();
    expect(await readFile(join(profileDir, "settings.json"), "utf8")).toBe("{ broken");
  });
});

describe("discoverProfiles", () => {
  it("finds ~/.claude-* directories that hold a Claude config", async () => {
    await write(join(profileDir, ".claude.json"), {});
    await mkdir(join(home, ".claude-empty"));
    expect(discoverProfiles(home)).toEqual([profileDir]);
  });
});

describe("installMissingPlugins", () => {
  it("adds a declared marketplace before installing, inside the profile", async () => {
    const calls: Array<{ args: string[]; dir: string }> = [];
    const settings = { extraKnownMarketplaces: { kanbai: { source: { source: "github", repo: "me/kanbai" } } } };
    const result = await installMissingPlugins(profileDir, settings, ["kanbai@kanbai"], async (args, dir) => {
      calls.push({ args, dir });
      return { code: 0, out: "" };
    });
    expect(calls.map((c) => c.args.join(" "))).toEqual(["plugin marketplace add me/kanbai", "plugin install kanbai@kanbai --scope user"]);
    expect(calls.every((c) => c.dir === profileDir)).toBe(true);
    expect(result.installed).toEqual(["kanbai@kanbai"]);
  });

  it("reads directory, github and url sources", () => {
    expect(marketplaceArgument({ source: { source: "directory", path: "/p" } })).toBe("/p");
    expect(marketplaceArgument({ source: { source: "git", url: "https://x" } })).toBe("https://x");
    expect(marketplaceArgument({})).toBeNull();
  });
});
