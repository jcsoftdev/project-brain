import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { writeFileAtomic } from "../atomic-write.js";
import { DATA_DIR } from "../constants.js";
import { parseProcessTable } from "../hooks/session-versions.js";
import {
  earlyReleaseCandidates,
  isNextInLine,
  parseBuildCores,
  requestCores,
  waitingLine,
  withoutWaiter,
  type BuildCoresState,
  type CoreDecision,
  type CoreRequest,
  type CoreReservation,
} from "./build-cores.js";
import { sightTestPhase, type BuildProcess, type TestPhaseSighting } from "./build-phase.js";
import { acquirePidFileLock, defaultIsAlive, readPidFileLockHolder, type PidFileLock } from "./sync-lock.js";

export const BUILD_CORES_FILE = "build-cores.json";
export const BUILD_CORES_LOCK_FILE = "build-cores.lock";
export const BUILD_TURN_POLL_MS = 1_000;
export const BUILD_TURN_MAX_WAIT_MS = 20 * 60_000;
export const BUILD_TURN_TEST_PHASE_POLLS = 3;
const STATE_LOCK_STALE_MS = 10_000;
const STATE_LOCK_WAIT_MS = 2_000;
const STATE_LOCK_RETRY_MS = 15;
const STATE_LOCK_UNUSABLE_ATTEMPTS = 5;
const PROBE_TIMEOUT_MS = 3_000;
const PS_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const NORMAL_MEMORY_PRESSURE = 1;

const USAGE = "Usage: project-brain build-turn --pid <shell pid> [--cores <n>] [--until-exit]";

export interface BuildClaim {
  cores?: number | null;
  untilExit?: boolean;
}

export interface BuildTurnDeps {
  dataDir?: string;
  cwd?: string;
  budget?: number;
  pollMs?: number;
  maxWaitMs?: number;
  stateLockWaitMs?: number;
  isAlive?: (pid: number) => boolean;
  listProcesses?: () => Promise<BuildProcess[]>;
  memoryPressured?: () => Promise<boolean>;
  log?: (line: string) => void;
}

export type BuildTurnOutcome = "taken" | "gave-up";

async function listProcesses(): Promise<BuildProcess[]> {
  const columns = ["-Aww", "-o", "pid=,ppid=,uid=,etime=,comm="];
  const { stdout } = await promisify(execFile)("ps", columns, { timeout: PROBE_TIMEOUT_MS, maxBuffer: PS_MAX_OUTPUT_BYTES });
  return parseProcessTable(stdout, "", Date.now());
}

async function memoryPressured(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const { stdout } = await promisify(execFile)("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], { timeout: PROBE_TIMEOUT_MS });
  return Number(stdout.trim()) > NORMAL_MEMORY_PRESSURE;
}

const readBuildCores = (dataDir: string): Promise<BuildCoresState> =>
  readFile(join(dataDir, BUILD_CORES_FILE), "utf8").then(parseBuildCores, () => parseBuildCores(""));

async function hasLiveOwner(lockPath: string): Promise<boolean> {
  const owner = await readPidFileLockHolder(lockPath);
  return owner !== null && defaultIsAlive(owner.pid) && Date.now() - owner.at <= STATE_LOCK_STALE_MS;
}

async function lockState(lockPath: string, waitMs: number): Promise<PidFileLock | "contended" | "unusable"> {
  const deadline = Date.now() + waitMs;
  let contended = false;
  for (;;) {
    const lock = await acquirePidFileLock(lockPath, { staleMs: STATE_LOCK_STALE_MS });
    if (lock) return lock;
    contended ||= await hasLiveOwner(lockPath);
    if (Date.now() >= deadline) return contended ? "contended" : "unusable";
    await Bun.sleep(STATE_LOCK_RETRY_MS * (1 + Math.random()));
  }
}

async function updateBuildCores<T extends { state: BuildCoresState }>(
  dataDir: string,
  lockWaitMs: number,
  update: (state: BuildCoresState) => T,
): Promise<T | "contended" | "unusable"> {
  const lockPath = join(dataDir, BUILD_CORES_LOCK_FILE);
  const lock = await lockState(lockPath, lockWaitMs);
  if (typeof lock === "string") return lock;
  try {
    const updated = update(await readBuildCores(dataDir));
    const written = await writeFileAtomic(join(dataDir, BUILD_CORES_FILE), JSON.stringify(updated.state), {
      beforeRename: async () => (await readPidFileLockHolder(lockPath))?.pid === process.pid,
    });
    return written ? updated : "contended";
  } finally {
    await lock.release();
  }
}

function compilePhaseWatch(list: () => Promise<BuildProcess[]>): (holders: CoreReservation[]) => Promise<Set<string>> {
  let sightings = new Map<string, TestPhaseSighting | null>();
  return async (holders) => {
    const rows = holders.length > 0 ? await list().catch(() => []) : [];
    sightings = new Map(holders.map(({ id, shellPid }) => [id, sightTestPhase(rows, shellPid, sightings.get(id) ?? null)]));
    return new Set([...sightings].flatMap(([id, seen]) => (seen && seen.polls >= BUILD_TURN_TEST_PHASE_POLLS ? [id] : [])));
  };
}

export async function takeBuildTurn(
  shellPid: number,
  claim: BuildClaim = {},
  deps: BuildTurnDeps = {},
): Promise<BuildTurnOutcome> {
  const dataDir = deps.dataDir ?? DATA_DIR;
  const budget = deps.budget ?? availableParallelism();
  const maxWaitMs = deps.maxWaitMs ?? BUILD_TURN_MAX_WAIT_MS;
  const lockWaitMs = deps.stateLockWaitMs ?? STATE_LOCK_WAIT_MS;
  const isAlive = deps.isAlive ?? defaultIsAlive;
  const log = deps.log ?? ((line: string) => console.error(line));
  const probeMemory = deps.memoryPressured ?? memoryPressured;
  const finishedHolders = compilePhaseWatch(deps.listProcesses ?? listProcesses);
  const request: CoreRequest = {
    id: randomUUID(),
    shellPid,
    waiterPid: process.pid,
    cores: claim.cores ?? budget,
    cwd: deps.cwd ?? process.cwd(),
    untilExit: claim.untilExit ?? false,
  };
  const deadline = Date.now() + maxWaitMs;
  let announcedPosition: number | null = null;
  let unusableLockAttempts = 0;

  const announce = (decision: Extract<CoreDecision, { kind: "waiting" }>) => {
    if (decision.position === announcedPosition) return;
    announcedPosition = decision.position;
    log(waitingLine(decision, request.cores, { budget, now: Date.now() }));
  };

  for (;;) {
    const seen = await readBuildCores(dataDir);
    const nextInLine = isNextInLine(seen, request);
    const [finishedCompiling, pressuredOrUnknown] = await Promise.all([
      finishedHolders(nextInLine ? earlyReleaseCandidates(seen, request) : []),
      nextInLine ? probeMemory().catch(() => false) : true,
    ]);
    const decision = await updateBuildCores(dataDir, lockWaitMs, (state) =>
      requestCores(state, request, { budget, now: Date.now(), isAlive, finishedCompiling, memoryPressured: pressuredOrUnknown }),
    );
    unusableLockAttempts = decision === "unusable" ? unusableLockAttempts + 1 : 0;
    if (unusableLockAttempts >= STATE_LOCK_UNUSABLE_ATTEMPTS) throw new Error(`cannot lock ${join(dataDir, BUILD_CORES_LOCK_FILE)}`);
    if (typeof decision !== "string" && decision.kind === "admitted") return "taken";
    if (Date.now() >= deadline) {
      await updateBuildCores(dataDir, lockWaitMs, (state) => ({ state: withoutWaiter(state, request.id) }));
      log(`project-brain: gave up waiting for build cores after ${Math.round(maxWaitMs / 60_000)} min; building anyway.`);
      return "gave-up";
    }
    if (typeof decision !== "string" && (nextInLine || decision.position > 1)) announce(decision);
    await Bun.sleep(deps.pollMs ?? BUILD_TURN_POLL_MS);
  }
}

function integerAfter(args: string[], flag: string): number | null {
  const at = args.indexOf(flag);
  const value = at === -1 ? Number.NaN : Number(args[at + 1]);
  return Number.isInteger(value) ? value : null;
}

export function parseShellPid(args: string[]): number | null {
  const pid = integerAfter(args, "--pid");
  return pid !== null && pid > 1 ? pid : null;
}

export function parseCores(args: string[]): number | null {
  const cores = integerAfter(args, "--cores");
  return cores !== null && cores > 0 ? cores : null;
}

export async function execute(args: string[], deps: BuildTurnDeps = {}): Promise<void> {
  const shellPid = parseShellPid(args);
  if (shellPid === null) {
    (deps.log ?? console.error)(USAGE);
    return;
  }
  await takeBuildTurn(shellPid, { cores: parseCores(args), untilExit: args.includes("--until-exit") }, deps).catch((err: unknown) =>
    (deps.log ?? console.error)(`project-brain: build turn unavailable (${err instanceof Error ? err.message : String(err)}); building without it.`),
  );
}
