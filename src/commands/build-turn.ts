import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DATA_DIR } from "../constants.js";
import { acquirePidFileLock, defaultIsAlive } from "./sync-lock.js";

export const BUILD_TURN_LOCK_FILE = "build-turn.lock";
export const BUILD_TURN_POLL_MS = 1_000;
export const BUILD_TURN_MAX_WAIT_MS = 20 * 60_000;
export const BUILD_TURN_STALE_MS = 45 * 60_000;

const USAGE = "Usage: project-brain build-turn --pid <shell pid>";

export interface BuildTurnDeps {
  dataDir?: string;
  pollMs?: number;
  maxWaitMs?: number;
  isAlive?: (pid: number) => boolean;
  log?: (line: string) => void;
}

export type BuildTurnOutcome = "taken" | "gave-up";

async function holderPid(path: string): Promise<number | null> {
  const record = await readFile(path, "utf8").then((text) => JSON.parse(text) as { pid?: unknown }, () => null);
  return typeof record?.pid === "number" ? record.pid : null;
}

export async function takeBuildTurn(shellPid: number, deps: BuildTurnDeps = {}): Promise<BuildTurnOutcome> {
  const path = join(deps.dataDir ?? DATA_DIR, BUILD_TURN_LOCK_FILE);
  const pollMs = deps.pollMs ?? BUILD_TURN_POLL_MS;
  const maxWaitMs = deps.maxWaitMs ?? BUILD_TURN_MAX_WAIT_MS;
  const isAlive = deps.isAlive ?? defaultIsAlive;
  const log = deps.log ?? ((line: string) => console.error(line));
  const deadline = Date.now() + maxWaitMs;
  let announced = false;

  for (;;) {
    if (await acquirePidFileLock(path, { pid: shellPid, isAlive, staleMs: BUILD_TURN_STALE_MS })) return "taken";
    const holder = await holderPid(path);
    if (holder === shellPid) return "taken";
    if (Date.now() >= deadline) {
      log(`project-brain: gave up waiting for the build turn after ${Math.round(maxWaitMs / 60_000)} min; building anyway.`);
      return "gave-up";
    }
    if (!announced) {
      log(`project-brain: another session is building (shell pid ${holder ?? "unknown"}); waiting for the machine-wide build turn.`);
      announced = true;
    }
    await Bun.sleep(pollMs);
  }
}

export function parseShellPid(args: string[]): number | null {
  const at = args.indexOf("--pid");
  const pid = at === -1 ? Number.NaN : Number(args[at + 1]);
  return Number.isInteger(pid) && pid > 1 ? pid : null;
}

export async function execute(args: string[], deps: BuildTurnDeps = {}): Promise<void> {
  const shellPid = parseShellPid(args);
  if (shellPid === null) {
    (deps.log ?? console.error)(USAGE);
    return;
  }
  await takeBuildTurn(shellPid, deps).catch((err: unknown) =>
    (deps.log ?? console.error)(`project-brain: build turn unavailable (${err instanceof Error ? err.message : String(err)}); building without it.`),
  );
}
