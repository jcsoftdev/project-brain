import { dirname, join } from "node:path";
import { withRefreshedHookCommands } from "./claude-settings.js";
import { updateSettingsFile } from "./settings-file.js";

export interface RefreshHooksOptions {
  settingsPath: string;
  projectDir: string;
  isTracked?: (path: string) => boolean;
}

function isTrackedByGit(path: string): boolean {
  const git = Bun.spawnSync(["git", "ls-files", "--error-unmatch", path], { cwd: dirname(path), stdout: "ignore", stderr: "ignore" });
  return git.exitCode === 0;
}

async function refreshFile(path: string, mayRewrite: () => boolean): Promise<boolean> {
  try {
    const outcome = await updateSettingsFile(path, (settings) => {
      const next = withRefreshedHookCommands(settings);
      return next !== null && mayRewrite() ? next : null;
    });
    return outcome === "written";
  } catch {
    return false;
  }
}

export async function refreshHookCommands(options: RefreshHooksOptions): Promise<string[]> {
  const { settingsPath, projectDir, isTracked = isTrackedByGit } = options;
  const projectSettings = join(projectDir, ".claude", "settings.json");
  const refreshed: string[] = [];

  if (await refreshFile(settingsPath, () => true)) refreshed.push(settingsPath);
  if (await refreshFile(projectSettings, () => !isTracked(projectSettings))) refreshed.push(projectSettings);
  return refreshed;
}
