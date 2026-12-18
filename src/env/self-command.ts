import { basename } from "node:path";
import { resolveLauncher } from "../server/supervisor.js";

const BACKGROUND_LAUNCHER: readonly string[] = process.platform === "darwin" ? ["/usr/sbin/taskpolicy", "-b"] : [];

export function selfCommand(
  args: string[],
  execPath: string = process.execPath,
  script: string | undefined = process.argv[1]
): string[] {
  const viaBun = /^bun(\.exe)?$/.test(basename(execPath)) && script;
  return [...(viaBun ? [execPath, script] : [execPath]), ...args];
}

export function backgroundSelfCommand(args: string[]): string[] {
  return [...BACKGROUND_LAUNCHER, ...resolveLauncher().argv, ...args];
}

export function spawnDetached(args: string[]): void {
  try {
    Bun.spawn(selfCommand(args), { stdio: ["ignore", "ignore", "ignore"], detached: true }).unref();
  } catch {}
}
