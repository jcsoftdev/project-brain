import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { spawnDetached } from "../env/self-command.js";
import { discoverProfiles, OPT_OUT_FILE, OVERLAY_FILE, syncProfile, type SyncReport } from "../profiles/sync.js";
import { installMissingPlugins, runProfileCli, type ProfileCli } from "../profiles/plugins.js";

export const PROFILE_USAGE = `Usage: project-brain profile sync [<dir> | --all] [--quiet] [--no-plugins]
       project-brain profile sync --hook

Keeps Claude Code config profiles (directories used with CLAUDE_CONFIG_DIR, such as
~/.claude-work) in step with ~/.claude:
  - settings.json is generated from ~/.claude/settings.json plus <dir>/${OVERLAY_FILE}, which holds
    only what that profile changes; edits made to the profile's settings.json are moved
    into ${OVERLAY_FILE} on the next sync
  - user-scope MCP servers from ~/.claude.json are added to <dir>/.claude.json
  - CLAUDE.md, skills, agents, commands, output-styles, overrides, themes and
    keybindings.json are linked to ~/.claude when the profile has none of its own
  - enabled plugins the profile has not installed are installed

With no <dir>, syncs $CLAUDE_CONFIG_DIR, or every ~/.claude-* profile when it is unset.
--hook is the SessionStart entry point: quiet, and plugins install in the background.
A profile containing a ${OPT_OUT_FILE} file is left alone.`;

export interface ProfileContext {
  home: string;
  baseDir: string;
  configDir: string | undefined;
  cli: ProfileCli;
}

export function defaultProfileContext(): ProfileContext {
  const baseSettings = process.env.BRAIN_CLAUDE_SETTINGS ?? join(homedir(), ".claude", "settings.json");
  return { home: homedir(), baseDir: dirname(baseSettings), configDir: process.env.CLAUDE_CONFIG_DIR, cli: runProfileCli };
}

function targetsOf(args: string[], ctx: ProfileContext): string[] {
  const explicit = args.find((arg) => !arg.startsWith("--"));
  if (explicit) return [resolve(explicit)];
  if (!args.includes("--all") && ctx.configDir) return [resolve(ctx.configDir)];
  return discoverProfiles(ctx.home);
}

function describe(report: SyncReport): string | null {
  const name = report.profileDir.replace(/^.*\//, "");
  if (report.skipped) return null;
  const parts = [
    report.settingsWritten ? "settings" : null,
    report.absorbed.length > 0 ? `kept own ${report.absorbed.join(", ")} in ${OVERLAY_FILE}` : null,
    report.mcpAdded.length > 0 ? `MCP ${report.mcpAdded.join(", ")}` : null,
    report.linked.length > 0 ? `linked ${report.linked.join(", ")}` : null,
    report.missingPlugins.length > 0 ? `${report.missingPlugins.length} plugin(s) to install` : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? `${name}: ${parts.join(" · ")}` : null;
}

async function installPlugins(profileDir: string, missing: string[], ctx: ProfileContext, quiet: boolean) {
  const settings = JSON.parse(await readFile(join(profileDir, "settings.json"), "utf8")) as Record<string, unknown>;
  const result = await installMissingPlugins(profileDir, settings, missing, ctx.cli);
  if (quiet) return;
  if (result.installed.length > 0) console.log(`  installed ${result.installed.join(", ")}`);
  for (const failure of result.failed) console.error(`  could not install ${failure.plugin}: ${failure.reason}`);
}

export async function profileCommand(args: string[], ctx: ProfileContext = defaultProfileContext()): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "install-plugins") {
    const [dir, ...plugins] = rest;
    if (dir) await installPlugins(dir, plugins, ctx, true);
    return;
  }
  if (sub !== "sync" || rest.includes("--help") || rest.includes("-h")) {
    console.log(PROFILE_USAGE);
    return;
  }

  const hook = rest.includes("--hook");
  const quiet = hook || rest.includes("--quiet");
  for (const profileDir of targetsOf(rest, ctx)) {
    try {
      const report = await syncProfile({ baseDir: ctx.baseDir, baseClaudeJson: join(ctx.home, ".claude.json"), profileDir });
      const line = describe(report);
      if (line && !quiet) console.log(line);
      if (report.missingPlugins.length === 0 || rest.includes("--no-plugins")) continue;
      if (hook) spawnDetached(["profile", "install-plugins", profileDir, ...report.missingPlugins]);
      else await installPlugins(profileDir, report.missingPlugins, ctx, quiet);
    } catch (error) {
      if (!hook) console.error(`${profileDir}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
