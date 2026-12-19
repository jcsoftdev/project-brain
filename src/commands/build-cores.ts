import { formatDuration } from "../indexer/progress.js";

export const WAITER_LOST_AFTER_MS = 30_000;
export const RESERVATION_STALE_MS = 45 * 60_000;

export interface CoreReservation {
  id: string;
  shellPid: number;
  cores: number;
  cwd: string;
  since: number;
  untilExit: boolean;
}

export interface CoreWaiter {
  id: string;
  shellPid: number;
  waiterPid: number;
  seenAt: number;
}

export interface BuildCoresState {
  reservations: CoreReservation[];
  waiters: CoreWaiter[];
}

export interface CoreRequest {
  id: string;
  shellPid: number;
  waiterPid: number;
  cores: number;
  cwd: string;
  untilExit: boolean;
}

export interface MachineView {
  budget: number;
  now: number;
  isAlive: (pid: number) => boolean;
  finishedCompiling: ReadonlySet<string>;
  memoryPressured: boolean;
}

export type BlockedBy = "queue" | "cores" | "memory";

export type CoreDecision =
  | { kind: "admitted"; state: BuildCoresState }
  | { kind: "waiting"; state: BuildCoresState; position: number; blockedBy: BlockedBy };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const isReservation = (value: unknown): value is CoreReservation =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.shellPid === "number" &&
  typeof value.cores === "number" &&
  typeof value.cwd === "string" &&
  typeof value.since === "number" &&
  typeof value.untilExit === "boolean";

const isWaiter = (value: unknown): value is CoreWaiter =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.shellPid === "number" &&
  typeof value.waiterPid === "number" &&
  typeof value.seenAt === "number";

const listOf = <T>(value: unknown, isEntry: (entry: unknown) => entry is T): T[] =>
  Array.isArray(value) ? value.filter(isEntry) : [];

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function parseBuildCores(text: string): BuildCoresState {
  const parsed = parseJson(text);
  if (!isRecord(parsed)) return { reservations: [], waiters: [] };
  return { reservations: listOf(parsed.reservations, isReservation), waiters: listOf(parsed.waiters, isWaiter) };
}

export const clampCores = (cores: number, budget: number): number => Math.min(Math.max(1, Math.floor(cores)), budget);

const releasesEarly = (held: CoreReservation): boolean => !held.untilExit;

export function isNextInLine(state: BuildCoresState, request: CoreRequest): boolean {
  return (state.waiters[0]?.id ?? request.id) === request.id;
}

export function earlyReleaseCandidates(state: BuildCoresState, request: CoreRequest): CoreReservation[] {
  return state.reservations.filter((held) => releasesEarly(held) && held.shellPid !== request.shellPid);
}

const coresHeld = (reservations: CoreReservation[]): number => reservations.reduce((sum, held) => sum + held.cores, 0);

function withoutDeparted(state: BuildCoresState, view: MachineView): BuildCoresState {
  return {
    reservations: state.reservations.filter(
      (held) =>
        view.isAlive(held.shellPid) &&
        view.now - held.since <= RESERVATION_STALE_MS &&
        !(releasesEarly(held) && view.finishedCompiling.has(held.id)),
    ),
    waiters: state.waiters.filter(
      (waiter) =>
        view.isAlive(waiter.shellPid) && view.isAlive(waiter.waiterPid) && view.now - waiter.seenAt <= WAITER_LOST_AFTER_MS,
    ),
  };
}

function enqueue(waiters: CoreWaiter[], { id, shellPid, waiterPid }: CoreRequest, now: number): CoreWaiter[] {
  const seen = { id, shellPid, waiterPid, seenAt: now };
  return waiters.some((waiter) => waiter.id === id)
    ? waiters.map((waiter) => (waiter.id === id ? seen : waiter))
    : [...waiters, seen];
}

function blocker(position: number, cores: number, others: CoreReservation[], view: MachineView): BlockedBy | null {
  if (position > 1) return "queue";
  if (coresHeld(others) + cores > view.budget) return "cores";
  if (others.length > 0 && view.memoryPressured) return "memory";
  return null;
}

export function withoutWaiter(state: BuildCoresState, id: string): BuildCoresState {
  return { ...state, waiters: state.waiters.filter((waiter) => waiter.id !== id) };
}

export function requestCores(state: BuildCoresState, request: CoreRequest, view: MachineView): CoreDecision {
  const current = withoutDeparted(state, view);
  const { id, shellPid, cwd, untilExit } = request;
  const cores = clampCores(request.cores, view.budget);
  const own = current.reservations.find((held) => held.shellPid === shellPid);
  const others = current.reservations.filter((held) => held.shellPid !== shellPid);
  const admittedWith = (reserved: number): CoreDecision => ({
    kind: "admitted",
    state: withoutWaiter(
      { reservations: [...others, { id, shellPid, cores: reserved, cwd, since: view.now, untilExit }], waiters: current.waiters },
      id,
    ),
  });
  if (own && own.cores >= cores) return admittedWith(own.cores);

  const waiters = enqueue(current.waiters, request, view.now);
  const position = waiters.findIndex((waiter) => waiter.id === id) + 1;
  const blockedBy = blocker(position, cores, others, view);
  if (blockedBy === null) return admittedWith(cores);
  return { kind: "waiting", state: { reservations: others, waiters }, position, blockedBy };
}

const WAIT_REASON: Record<BlockedBy, string> = {
  queue: "earlier builds go first",
  cores: "not enough free cores",
  memory: "the system is short of memory",
};

export function waitingLine(
  { state, position, blockedBy }: Extract<CoreDecision, { kind: "waiting" }>,
  cores: number,
  { budget, now }: Pick<MachineView, "budget" | "now">,
): string {
  const holders = state.reservations.map(
    (held) => `${held.cwd} holds ${held.cores} (for ${formatDuration(now - held.since)})`,
  );
  const heldBy = holders.length > 0 ? holders.join(", ") : "no build holds cores";
  return `project-brain: waiting for ${clampCores(cores, budget)} of ${budget} build cores, position ${position} in the queue, ${WAIT_REASON[blockedBy]}; ${heldBy}.`;
}
