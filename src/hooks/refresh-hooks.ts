import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withRefreshedHookCommands } from "./claude-settings.js";
import { updateSettingsFile } from "./settings-file.js";

export interface RefreshHooksOptions {
  userSettings: string[];
  projectDir: string;
}

const UNTRACKED = 1;

function isOutsideVersionControl(file: string): boolean {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"));
  const git = Bun.spawnSync(["git", "ls-files", "--error-unmatch", "--", file], {
    cwd: dirname(file),
    env: { ...Object.fromEntries(inherited), LC_ALL: "C" },
    stdout: "ignore",
    stderr: "pipe",
  });
  return git.exitCode === UNTRACKED || git.stderr.toString().includes("not a git repository");
}

async function refreshFile(path: string, mayRewrite: (file: string) => boolean): Promise<boolean> {
  try {
    const file = await realpath(path);
    const outcome = await updateSettingsFile(file, (settings) => {
      const next = withRefreshedHookCommands(settings);
      return next !== null && mayRewrite(file) ? next : null;
    });
    return outcome === "written";
  } catch {
    return false;
  }
}

export async function refreshHookCommands({ userSettings, projectDir }: RefreshHooksOptions): Promise<string[]> {
  const projectSettings = join(projectDir, ".claude", "settings.json");
  const refreshed: string[] = [];

  for (const path of userSettings) {
    if (await refreshFile(path, () => true)) refreshed.push(path);
  }
  if (await refreshFile(projectSettings, isOutsideVersionControl)) refreshed.push(projectSettings);
  return refreshed;
}
