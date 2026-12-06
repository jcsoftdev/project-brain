import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { acquirePidFileLock, defaultIsAlive, readPidFileLockHolder, type PidFileLock } from "./sync-lock.js";
import type { EmbeddingClient } from "../types.js";

export const EMBED_TURN_LOCK_FILE = "embed-turn.lock";
export const EMBED_WAITING_TICKETS_DIR = "embed-turns";
export const EMBED_LIVE_RUNS_DIR = "embed-runs";

export const EMBED_LOCK_WAIT_MS = 15 * 60_000;
export const EMBED_TURN_POLL_MS = 100;
export const EMBED_TURN_ABANDONED_AFTER_MS = 10 * 60_000;
export const EMBED_TURN_REFRESH_MS = 60_000;
export const ORPHANED_TMP_FILE_AFTER_MS = 60_000;
export const EMBED_TICKET_HEARTBEAT_LOST_AFTER_MS = 30_000;
export const EMBED_RUN_HEARTBEAT_MS = 5 * 60_000;
export const EMBED_RUN_HEARTBEAT_LOST_AFTER_MS = 3 * EMBED_RUN_HEARTBEAT_MS;

export const embedTurnLockPath = (dataDir: string): string => join(dataDir, EMBED_TURN_LOCK_FILE);
const waitingTicketsDir = (dataDir: string): string => join(dataDir, EMBED_WAITING_TICKETS_DIR);
const liveRunsDir = (dataDir: string): string => join(dataDir, EMBED_LIVE_RUNS_DIR);

export function resolveEmbedLockWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.BRAIN_EMBED_LOCK_WAIT_MS?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : EMBED_LOCK_WAIT_MS;
}

const NEVER_SERVED = 0;

interface WaitingTicket {
  id: string;
  pid: number;
  root: string;
  runLastServedAt: number;
  createdAt: number;
  heartbeatAt: number;
}

export interface LiveEmbedRun {
  id: string;
  pid: number;
  root: string;
  heartbeatAt: number;
}

const isWaitingTicket = (v: any): v is WaitingTicket =>
  typeof v?.id === "string" &&
  typeof v.pid === "number" &&
  typeof v.runLastServedAt === "number" &&
  typeof v.createdAt === "number" &&
  typeof v.heartbeatAt === "number";

const isLiveEmbedRun = (v: any): v is LiveEmbedRun =>
  typeof v?.id === "string" && typeof v.pid === "number" && typeof v.heartbeatAt === "number";

const longestUnservedFirst = (a: WaitingTicket, b: WaitingTicket): number =>
  a.runLastServedAt - b.runLastServedAt || a.createdAt - b.createdAt || a.id.localeCompare(b.id);

async function writeJsonAtomically(file: string, value: unknown): Promise<void> {
  const aside = `${file}.${randomUUID()}.tmp`;
  const body = JSON.stringify(value);
  await writeFile(aside, body).catch(async () => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(aside, body);
  });
  await rename(aside, file).catch(async (err) => {
    await unlink(aside).catch(() => {});
    throw err;
  });
}

const vanishedSinceListing = (err: unknown): boolean => (err as NodeJS.ErrnoException)?.code === "ENOENT";

async function removeTmpFilesOfCrashedWriters(dir: string, names: string[], now: () => number): Promise<void> {
  for (const name of names.filter((n) => n.endsWith(".tmp"))) {
    const file = join(dir, name);
    const writtenAt = await stat(file).then((s) => s.mtimeMs, () => null);
    if (writtenAt !== null && now() - writtenAt > ORPHANED_TMP_FILE_AFTER_MS) await unlink(file).catch(() => {});
  }
}

async function readEntriesDiscardingTheRest<T>(
  dir: string,
  isEntry: (v: unknown) => v is T,
  isCurrent: (entry: T) => boolean,
  now: () => number
): Promise<T[]> {
  const allNames = await readdir(dir).catch(() => [] as string[]);
  await removeTmpFilesOfCrashedWriters(dir, allNames, now);
  const names = allNames.filter((n) => n.endsWith(".json"));
  const current: T[] = [];
  for (const name of names) {
    const file = join(dir, name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file, "utf-8"));
    } catch (err) {
      if (vanishedSinceListing(err)) continue;
      parsed = null;
    }
    if (isEntry(parsed) && isCurrent(parsed)) current.push(parsed);
    else await unlink(file).catch(() => {});
  }
  return current;
}

export interface EmbedPresenceOptions {
  isAlive?: (pid: number) => boolean;
  now?: () => number;
}

export function liveEmbedRuns(dataDir: string, opts: EmbedPresenceOptions = {}): Promise<LiveEmbedRun[]> {
  const isAlive = opts.isAlive ?? defaultIsAlive;
  const now = opts.now ?? Date.now;
  return readEntriesDiscardingTheRest(
    liveRunsDir(dataDir),
    isLiveEmbedRun,
    (run) => isAlive(run.pid) && now() - run.heartbeatAt <= EMBED_RUN_HEARTBEAT_LOST_AFTER_MS,
    now
  );
}

export class EmbedTurnTimeoutError extends Error {
  constructor(
    readonly aheadPid: number | null,
    readonly waitedMs: number
  ) {
    super(formatTimeoutMessage(aheadPid, waitedMs));
    this.name = "EmbedTurnTimeoutError";
  }
}

export interface EmbedTurns {
  take<T>(batch: () => Promise<T>): Promise<T>;
  takingTurns(client: EmbeddingClient): EmbeddingClient;
}

export interface EmbedTurnsOptions extends EmbedPresenceOptions {
  dataDir: string;
  root: string;
  pid?: number;
  perBatchWaitMs?: number;
  pollMs?: number;
  onFirstWait?: (aheadPid: number | null) => void;
  sleep?: (ms: number) => Promise<void>;
  runHeartbeatMs?: number;
  turnRefreshMs?: number;
}

function createEmbedTurns(opts: EmbedTurnsOptions): EmbedTurns {
  const { dataDir, root } = opts;
  const pid = opts.pid ?? process.pid;
  const isAlive = opts.isAlive ?? defaultIsAlive;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = opts.pollMs ?? EMBED_TURN_POLL_MS;
  const lockPath = embedTurnLockPath(dataDir);
  let runLastServedAt = NEVER_SERVED;
  let announcedWait = false;

  const tryTurnLock = (): Promise<PidFileLock | null> =>
    acquirePidFileLock(lockPath, { pid, isAlive, now, staleMs: EMBED_TURN_ABANDONED_AFTER_MS });

  const waitingTickets = (): Promise<WaitingTicket[]> =>
    readEntriesDiscardingTheRest(
      waitingTicketsDir(dataDir),
      isWaitingTicket,
      (t) => isAlive(t.pid) && now() - t.heartbeatAt <= EMBED_TICKET_HEARTBEAT_LOST_AFTER_MS,
      now
    );

  async function takeUncontendedTurn(): Promise<PidFileLock | null> {
    return (await waitingTickets()).length === 0 ? tryTurnLock() : null;
  }

  async function queueForTurn(): Promise<PidFileLock> {
    const perBatchWaitMs = opts.perBatchWaitMs ?? resolveEmbedLockWaitMs();
    const queuedAt = now();
    const ticket: WaitingTicket = { id: randomUUID(), pid, root, runLastServedAt, createdAt: queuedAt, heartbeatAt: queuedAt };
    const ticketFile = join(waitingTicketsDir(dataDir), `${pid}-${ticket.id}.json`);
    try {
      for (;;) {
        ticket.heartbeatAt = now();
        await writeJsonAtomically(ticketFile, ticket);
        const queue = (await waitingTickets()).sort(longestUnservedFirst);
        const atHead = queue[0]?.id === ticket.id;
        const lock = atHead ? await tryTurnLock() : null;
        if (lock) return lock;

        const aheadPid = async (): Promise<number | null> =>
          (await readPidFileLockHolder(lockPath))?.pid ?? queue.find((t) => t.id !== ticket.id)?.pid ?? null;
        if (!announcedWait) {
          announcedWait = true;
          opts.onFirstWait?.(await aheadPid());
        }
        const waitedMs = now() - queuedAt;
        if (waitedMs >= perBatchWaitMs) throw new EmbedTurnTimeoutError(await aheadPid(), waitedMs);
        await sleep(Math.min(pollMs, perBatchWaitMs - waitedMs));
      }
    } finally {
      await unlink(ticketFile).catch(() => {});
    }
  }

  const turns: EmbedTurns = {
    async take(batch) {
      const lock = (await takeUncontendedTurn()) ?? (await queueForTurn());
      let refreshing: Promise<void> = Promise.resolve();
      const keepingTurnFresh = setInterval(() => {
        refreshing = refreshing.then(() => lock.refresh()).catch(() => {});
      }, opts.turnRefreshMs ?? EMBED_TURN_REFRESH_MS);
      keepingTurnFresh.unref?.();
      try {
        return await batch();
      } finally {
        clearInterval(keepingTurnFresh);
        await refreshing;
        runLastServedAt = now();
        await lock.release().catch(() => {});
      }
    },
    takingTurns(client) {
      const embedInTurn = (texts: string[]) => turns.take(() => client.embed(texts));
      return new Proxy(client, {
        get(target, prop) {
          if (prop === "embed") return embedInTurn;
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
  return turns;
}

export async function withEmbedTurns<T>(opts: EmbedTurnsOptions, run: (turns: EmbedTurns) => Promise<T>): Promise<T> {
  const pid = opts.pid ?? process.pid;
  const now = opts.now ?? Date.now;
  const id = randomUUID();
  const presenceFile = join(liveRunsDir(opts.dataDir), `${pid}-${id}.json`);
  const beat = (): Promise<void> =>
    writeJsonAtomically(presenceFile, { id, pid, root: opts.root, heartbeatAt: now() } satisfies LiveEmbedRun).catch(() => {});

  await beat();
  const heartbeat = setInterval(() => void beat(), opts.runHeartbeatMs ?? EMBED_RUN_HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    return await run(createEmbedTurns(opts));
  } finally {
    clearInterval(heartbeat);
    await unlink(presenceFile).catch(() => {});
  }
}

export function indexingInTurns<T>(
  embedTurnsDataDir: string | undefined,
  root: string,
  client: EmbeddingClient,
  index: (client: EmbeddingClient) => Promise<T>
): Promise<T> {
  if (embedTurnsDataDir === undefined) return index(client);
  return withEmbedTurns({ dataDir: embedTurnsDataDir, root }, (turns) => index(turns.takingTurns(client)));
}

const formatPid = (pid: number | null): string => (pid === null ? "" : ` (pid ${pid})`);
const formatDuration = (ms: number): string =>
  ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)} min`;

export function formatWaitMessage(aheadPid: number | null): string {
  return `Another project-brain run is embedding${formatPid(aheadPid)}: taking turns with it, one batch each.`;
}

export function formatSkippedHookSyncMessage(root: string, timeout: EmbedTurnTimeoutError): string {
  return `sync: skipped ${root}, no turn to embed within ${formatDuration(timeout.waitedMs)}${formatPid(timeout.aheadPid)}; its next commit syncs again.`;
}

export function formatTimeoutMessage(aheadPid: number | null, waitedMs: number): string {
  return `waited ${formatDuration(waitedMs)} for a turn to embed while another project-brain run${formatPid(aheadPid)} kept it. Retry when it finishes, or raise BRAIN_EMBED_LOCK_WAIT_MS.`;
}
