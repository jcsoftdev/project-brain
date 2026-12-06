import { basename } from "node:path";

export function selfCommand(
  args: string[],
  execPath: string = process.execPath,
  script: string | undefined = process.argv[1]
): string[] {
  const viaBun = /^bun(\.exe)?$/.test(basename(execPath)) && script;
  return [...(viaBun ? [execPath, script] : [execPath]), ...args];
}

export function spawnDetached(args: string[]): void {
  try {
    Bun.spawn(selfCommand(args), { stdio: ["ignore", "ignore", "ignore"], detached: true }).unref();
  } catch {}
}
