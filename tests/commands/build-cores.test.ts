import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseBuildCores,
  RESERVATION_STALE_MS,
  requestCores,
  WAITER_LOST_AFTER_MS,
  waitingLine,
  type BuildCoresState,
  type CoreRequest,
  type MachineView,
} from "../../src/commands/build-cores.js";
import { buildCost, configuredCargoJobs, coresForJobs, jobsFlag, jobsInConfig } from "../../src/commands/build-cost.js";
import {
  BUILD_CORES_FILE,
  BUILD_CORES_LOCK_FILE,
  execute,
  parseCores,
  parseShellPid,
  takeBuildTurn,
  type BuildTurnDeps,
} from "../../src/commands/build-turn.js";
import type { BuildProcess } from "../../src/commands/build-phase.js";
import { heavyBuilds } from "../../src/hooks/build-turn.js";

const NOW = 1_000_000_000;
const BUDGET = 16;

const reservation = (id: string, cores: number, shellPid: number, since = NOW) => ({ id, cores, shellPid, cwd: `/w/${id}`, since, untilExit: false });
const waiter = (id: string, shellPid: number, seenAt = NOW) => ({ id, shellPid, waiterPid: shellPid + 1000, seenAt });
const request = (cores: number, shellPid = 30, id = "me"): CoreRequest => ({ id, shellPid, waiterPid: shellPid + 1000, cores, cwd: "/w/me", untilExit: false });
const view = (over: Partial<MachineView> = {}): MachineView => ({
  budget: BUDGET,
  now: NOW,
  isAlive: () => true,
  finishedCompiling: new Set(),
  memoryPressured: false,
  ...over,
});
const held = (state: BuildCoresState) => state.reservations.map(({ id, cores }) => [id, cores]);

describe("requestCores", () => {
  const eight = reservation("a", 8, 10);
  const whole = reservation("a", 16, 10);
  const ahead = waiter("w", 20);

  it.each<[string, BuildCoresState, number, Partial<MachineView>]>([
    ["nothing is held", { reservations: [], waiters: [] }, 16, {}],
    ["the cost fits beside another build", { reservations: [eight], waiters: [] }, 8, {}],
    ["the request exceeds the budget of an idle machine", { reservations: [], waiters: [] }, 64, {}],
    ["the holder's shell exited", { reservations: [whole], waiters: [] }, 16, { isAlive: (pid) => pid !== 10 }],
    ["the holder finished compiling", { reservations: [whole], waiters: [] }, 16, { finishedCompiling: new Set(["a"]) }],
    ["the holder is stale", { reservations: [reservation("a", 16, 10, NOW - RESERVATION_STALE_MS - 1)], waiters: [] }, 16, {}],
    ["memory is short but nobody holds cores", { reservations: [], waiters: [] }, 8, { memoryPressured: true }],
    ["the waiter ahead lost its process", { reservations: [], waiters: [ahead] }, 8, { isAlive: (pid) => pid !== 1020 }],
    ["the waiter ahead lost its shell", { reservations: [], waiters: [ahead] }, 8, { isAlive: (pid) => pid !== 20 }],
    ["the waiter ahead stopped polling", { reservations: [], waiters: [waiter("w", 20, NOW - WAITER_LOST_AFTER_MS - 1)] }, 8, {}],
  ])("admits when %s", (_name, state, cores, over) => {
    const decision = requestCores(state, request(cores), view(over));
    expect(decision.kind).toBe("admitted");
    expect(held(decision.state).at(-1)).toEqual(["me", Math.min(cores, BUDGET)]);
    expect(decision.state.waiters.some(({ id }) => id === "me")).toBe(false);
  });

  it.each<[string, BuildCoresState, number, Partial<MachineView>, string, number]>([
    ["the cost does not fit", { reservations: [eight], waiters: [] }, 9, {}, "cores", 1],
    ["an earlier request still waits, though the cost would fit", { reservations: [eight], waiters: [ahead] }, 8, {}, "queue", 2],
    ["memory is short and another build holds cores", { reservations: [eight], waiters: [] }, 8, { memoryPressured: true }, "memory", 1],
    [
      "the holder finished one of its builds but keeps its cores until its shell exits",
      { reservations: [{ ...whole, untilExit: true }], waiters: [] },
      8,
      { finishedCompiling: new Set(["a"]) },
      "cores",
      1,
    ],
  ])("waits when %s", (_name, state, cores, over, blockedBy, position) => {
    expect(requestCores(state, request(cores), view(over))).toMatchObject({ kind: "waiting", blockedBy, position });
  });

  it("serves a whole-machine request before the smaller ones that arrived after it", () => {
    let state: BuildCoresState = { reservations: [eight], waiters: [] };
    state = requestCores(state, request(16, 40, "big"), view()).state;
    state = requestCores(state, request(8, 50, "small"), view()).state;
    const holderGone = view({ isAlive: (pid) => pid !== 10 });
    const small = requestCores(state, request(8, 50, "small"), holderGone);
    expect(small).toMatchObject({ kind: "waiting", position: 2 });
    const big = requestCores(small.state, request(16, 40, "big"), holderGone);
    expect(big.kind).toBe("admitted");
    expect(held(big.state)).toEqual([["big", 16]]);
  });

  it("re-admits a holding shell under a new id, and queues it when it asks for more than it holds", () => {
    const state = { reservations: [eight, reservation("b", 8, 11)], waiters: [] };
    expect(held(requestCores(state, request(4, 10), view()).state)).toEqual([["b", 8], ["me", 8]]);
    const more = requestCores(state, request(16, 10), view());
    expect(more).toMatchObject({ kind: "waiting", blockedBy: "cores" });
    expect(held(more.state)).toEqual([["b", 8]]);
  });

  it("names the holder's directory, its time and the queue position", () => {
    const state = { reservations: [reservation("a", 16, 10, NOW - 90_000)], waiters: [waiter("w", 20)] };
    const decision = requestCores(state, request(8), view());
    if (decision.kind !== "waiting") throw new Error("expected to wait");
    expect(waitingLine(decision, 8, { budget: BUDGET, now: NOW })).toBe(
      "project-brain: waiting for 8 of 16 build cores, position 2 in the queue, earlier builds go first; /w/a holds 16 (for 1m 30s).",
    );
  });

  it("reads damaged state as far as it is valid", () => {
    expect(parseBuildCores("{")).toEqual({ reservations: [], waiters: [] });
    expect(parseBuildCores(JSON.stringify({ reservations: [eight, { id: 1 }], waiters: "x" }))).toEqual({ reservations: [eight], waiters: [] });
  });
});

describe("build cost", () => {
  const costOf = (command: string, environmentJobs?: string, configured: string | number | null = null) =>
    buildCost(heavyBuilds(command, "/w"), BUDGET, { environmentJobs, configuredJobs: async () => configured });

  it.each<[string, number, string?, (string | number)?]>([
    ["cargo build", 16],
    ["cargo build", 8, undefined, 8],
    ["cargo build", 6, "6", 8],
    ["CARGO_BUILD_JOBS=5 cargo build", 5, "6", 8],
    ["export CARGO_BUILD_JOBS=5; cargo build", 5, "6", 8],
    ["CARGO_BUILD_JOBS=5 cargo build -j 4", 4, "6", 8],
    ["cargo build -j4", 4],
    ["cargo -j 4 build", 4],
    ["cargo test --jobs=3 -p core", 3],
    ["cargo build -j 64", 16],
    ["cargo build -j -2", 14],
    ["cargo build -j default", 16, undefined, 8],
    ["cargo build -j $JOBS", 16, undefined, 8],
    ["cargo build \\\n  -j 4", 4, undefined, 8],
    ["cargo test -- -j 2", 8, undefined, 8],
    ["cargo nextest run -j 2", 8, undefined, 8],
    ["cargo nextest run --build-jobs 2", 2, undefined, 8],
    ["cargo build -j 2 && cargo test -j 6 | tail -j 9", 6],
    ["cargo build -j 2; ./gradlew build", 16],
    ["CARGO_BUILD_JOBS=2 cargo build && cargo test", 8, undefined, 8],
    ["CARGO_BUILD_JOBS=2 cargo fmt; cargo test", 8, undefined, 8],
    ["echo CARGO_BUILD_JOBS=2; cargo test", 8, undefined, 8],
    ["export RUST_LOG=x CARGO_BUILD_JOBS=2; cargo build && cargo test", 2, undefined, 8],
    ["export CARGO_BUILD_JOBS=2; CARGO_BUILD_JOBS=5 cargo build", 5, undefined, 8],
    ["cargo build -j 5 & cargo build -j 6", 11],
    ["cargo build -j 8 & (cd b && cargo build -j 8) & wait", 16],
    ["cargo build -j 12 & cargo build -j 12", 16],
    ["cargo build -j 2 & cargo build -j 3 && cargo test -j 4", 6],
    ["cargo build -j 5 2>&1 && cargo test -j 6 &> log; cargo doc -j 4 |& tail", 6],
    ["./gradlew build", 16, "4", 4],
    ["xcodebuild -jobs 4", 16, "4", 4],
    ["swift build -j 4", 16, "4", 4],
  ])("%s costs %d", async (command, cores, environmentJobs, configured) => {
    expect(await costOf(command, environmentJobs, configured ?? null)).toBe(cores);
  });

  it.each<[string, string]>([
    ["cargo build", "/w"],
    ["cd crates/app && cargo t", "/w/crates/app"],
    ["cd /abs && cd sub && cargo t", "/abs/sub"],
    ['cd "/with space/app" && cargo t', "/with space/app"],
    ["cd $DIR && cargo t", "/w"],
    ["git commit -m 'cd /no && x' && cargo t", "/w"],
  ])("reads the config of the directory %s runs in", (command, directory) => {
    expect(heavyBuilds(command, "/w").at(-1)?.directory).toBe(directory);
  });

  it("clamps jobs and reads what it cannot parse as the whole budget", () => {
    expect([8, "8", -20, 0, "x", "", null].map((jobs) => coresForJobs(jobs, BUDGET))).toEqual([8, 8, 1, 16, 16, 16, 16]);
    expect(jobsFlag("cargo build --release")).toBeNull();
    expect(jobsInConfig("[build]\njobs = 8\n")).toBe(8);
    expect(jobsInConfig("[build\njobs")).toBeNull();
  });
});

describe("with a data directory", () => {
  let dataDir: string;
  const processes: Bun.Subprocess[] = [];
  const liveShell = () => {
    const proc = Bun.spawn(["sleep", "30"]);
    processes.push(proc);
    return proc;
  };
  const deps = (over: BuildTurnDeps = {}): BuildTurnDeps => ({
    dataDir,
    budget: BUDGET,
    pollMs: 10,
    maxWaitMs: 5_000,
    listProcesses: async () => [],
    memoryPressured: async () => false,
    log: () => {},
    ...over,
  });
  const reservedBy = async () =>
    parseBuildCores(await readFile(join(dataDir, BUILD_CORES_FILE), "utf8")).reservations.map(({ shellPid }) => shellPid);

  const queued = async () => parseBuildCores(await readFile(join(dataDir, BUILD_CORES_FILE), "utf8")).waiters.length;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "pb-build-cores-"));
  });
  afterEach(async () => {
    for (const proc of processes.splice(0)) proc.kill("SIGKILL");
    await rm(dataDir, { recursive: true, force: true });
  });

  it("prefers the nearest cargo config and falls back to the home one", async () => {
    const home = join(dataDir, "home");
    const project = join(dataDir, "project");
    await mkdir(join(project, ".cargo"), { recursive: true });
    await mkdir(join(project, "crates", "a"), { recursive: true });
    await mkdir(home);
    await writeFile(join(home, "config.toml"), "[build]\njobs = 8\n");
    expect(await configuredCargoJobs(join(project, "crates", "a"), home)).toBe(8);
    await writeFile(join(project, ".cargo", "config.toml"), "[build]\njobs = 3\n");
    expect(await configuredCargoJobs(join(project, "crates", "a"), home)).toBe(3);
  });

  it("admits two half-machine builds at once and holds the third until a shell exits", async () => {
    const [first, second, third] = [liveShell(), liveShell(), liveShell()];
    const lines: string[] = [];
    expect(await takeBuildTurn(first.pid, { cores: 8 }, deps({ cwd: "/w/first" }))).toBe("taken");
    expect(await takeBuildTurn(second.pid, { cores: 8 }, deps())).toBe("taken");
    const waiting = takeBuildTurn(third.pid, { cores: 8 }, deps({ log: (line) => lines.push(line) }));
    await Bun.sleep(100);
    expect(await reservedBy()).toEqual([first.pid, second.pid]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("/w/first holds 8");

    first.kill();
    await first.exited;
    expect(await waiting).toBe("taken");
    expect(await reservedBy()).toEqual([second.pid, third.pid]);
  });

  it("takes the cores of a live shell once it only runs tests, not while it compiles", async () => {
    const [holder, waiting] = [liveShell(), liveShell()];
    await takeBuildTurn(holder.pid, {}, deps());
    let child = "rustc";
    const listProcesses = async (): Promise<BuildProcess[]> => [
      { pid: holder.pid, ppid: 1, comm: "/bin/zsh" },
      { pid: 900_001, ppid: holder.pid, comm: "cargo" },
      { pid: 900_002, ppid: 900_001, comm: child },
    ];
    const outcome = takeBuildTurn(waiting.pid, { cores: 8 }, deps({ listProcesses }));
    await Bun.sleep(150);
    expect(await reservedBy()).toEqual([holder.pid]);
    child = "/w/target/debug/build/term-ui/cde9c33ecb56bce2/out/list_memory-cde9c33ecb56bce2";
    expect(await outcome).toBe("taken");
    expect(holder.exitCode).toBeNull();
    expect(await reservedBy()).toEqual([waiting.pid]);
  });

  it("gives up after the maximum wait, leaves the queue, and keeps waiting through failed probes until then", async () => {
    const lines: string[] = [];
    await takeBuildTurn(liveShell().pid, {}, deps());
    const failing = { listProcesses: () => Promise.reject(new Error("ps")), memoryPressured: () => Promise.reject(new Error("sysctl")) };
    expect(await takeBuildTurn(liveShell().pid, { cores: 8 }, deps({ ...failing, maxWaitMs: 60, log: (line) => lines.push(line) }))).toBe("gave-up");
    expect(lines.at(-1)).toContain("building anyway");
    expect(parseBuildCores(await readFile(join(dataDir, BUILD_CORES_FILE), "utf8")).waiters).toEqual([]);
  });

  it("keeps the cores of a command with several builds while its tests run", async () => {
    const [holder, waiting] = [liveShell(), liveShell()];
    await takeBuildTurn(holder.pid, { untilExit: true }, deps());
    const listProcesses = async (): Promise<BuildProcess[]> => [
      { pid: holder.pid, ppid: 1, comm: "/bin/zsh" },
      { pid: 900_001, ppid: holder.pid, comm: "cargo" },
      { pid: 900_002, ppid: 900_001, comm: "/w/target/debug/deps/core-cde9c33ecb56bce2" },
    ];
    const outcome = takeBuildTurn(waiting.pid, { cores: 8 }, deps({ listProcesses }));
    await Bun.sleep(150);
    expect(await reservedBy()).toEqual([holder.pid]);
    holder.kill();
    await holder.exited;
    expect(await outcome).toBe("taken");
  });

  it("probes the machine only for the waiter at the head of the queue", async () => {
    const holder = liveShell();
    await takeBuildTurn(holder.pid, {}, deps());
    const probes = { head: 0, second: 0 };
    const counting = (who: keyof typeof probes) =>
      deps({
        listProcesses: async () => {
          probes[who]++;
          return [];
        },
        memoryPressured: async () => {
          probes[who]++;
          return false;
        },
      });
    const head = takeBuildTurn(liveShell().pid, {}, counting("head"));
    while ((await queued()) < 1) await Bun.sleep(5);
    const secondShell = liveShell();
    const second = takeBuildTurn(secondShell.pid, { cores: 8 }, counting("second"));
    while ((await queued()) < 2) await Bun.sleep(5);
    const headProbes = probes.head;
    while (probes.head < headProbes + 6) await Bun.sleep(5);
    expect(probes.second).toBe(0);
    holder.kill();
    await holder.exited;
    expect(await head).toBe("taken");
    for (const proc of processes) if (proc.pid !== secondShell.pid) proc.kill();
    expect(await second).toBe("taken");
  });

  it("builds after a few attempts, with one line, when the state lock can never be taken", async () => {
    await mkdir(join(dataDir, BUILD_CORES_LOCK_FILE));
    const lines: string[] = [];
    const args = ["--pid", String(liveShell().pid), "--cores", "8"];
    const startedAt = Date.now();
    await execute(args, deps({ stateLockWaitMs: 20, log: (line) => lines.push(line) }));
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("building without it");
  });

  it("keeps waiting for a state lock that live processes keep taking", async () => {
    const lockPath = join(dataDir, BUILD_CORES_LOCK_FILE);
    const other = liveShell();
    await writeFile(lockPath, JSON.stringify({ pid: other.pid, at: Date.now(), id: "busy" }));
    const outcome = takeBuildTurn(liveShell().pid, { cores: 8 }, deps({ stateLockWaitMs: 5 }));
    await Bun.sleep(400);
    await rm(lockPath);
    expect(await outcome).toBe("taken");
  });

  it("recovers a state lock whose owner crashed", async () => {
    const crashed = Bun.spawn(["true"]);
    await crashed.exited;
    await writeFile(join(dataDir, BUILD_CORES_LOCK_FILE), JSON.stringify({ pid: crashed.pid, at: Date.now(), id: "crashed" }));
    expect(await takeBuildTurn(liveShell().pid, { cores: 8 }, deps())).toBe("taken");
  });

  const CONTENDER = `
    const { takeBuildTurn } = await import(process.env.BUILD_TURN_MODULE);
    const { appendFileSync, existsSync } = await import("node:fs");
    const { DATA_DIR_UNDER_TEST: dataDir, LEDGER: ledger, GO: go, CORES } = process.env;
    const cores = Number(CORES);
    while (!existsSync(go)) await Bun.sleep(1);
    const options = { dataDir, budget: 16, pollMs: 5, maxWaitMs: 20_000, listProcesses: async () => [], memoryPressured: async () => false };
    const outcome = await takeBuildTurn(process.pid, { cores }, { ...options, log: () => {} });
    appendFileSync(ledger, JSON.stringify({ delta: cores, outcome }) + "\\n");
    await Bun.sleep(60);
    appendFileSync(ledger, JSON.stringify({ delta: -cores, outcome }) + "\\n");
  `;

  const contend = (cores: number) => {
    const proc = Bun.spawn([process.execPath, "-e", CONTENDER], {
      env: {
        ...process.env,
        BUILD_TURN_MODULE: join(import.meta.dir, "../../src/commands/build-turn.ts"),
        DATA_DIR_UNDER_TEST: dataDir,
        LEDGER: join(dataDir, "ledger"),
        GO: join(dataDir, "go"),
        CORES: String(cores),
      },
      stdout: "ignore",
      stderr: "inherit",
    });
    processes.push(proc);
    return proc;
  };

  it("never reserves more cores than the budget across contending processes", async () => {
    const contenders = [8, 8, 16, 4, 4, 8, 12, 2, 8, 16, 6, 8].map(contend);
    await Bun.sleep(300);
    await writeFile(join(dataDir, "go"), "");
    expect(await Promise.all(contenders.map((proc) => proc.exited))).toEqual(contenders.map(() => 0));

    const ledger = (await readFile(join(dataDir, "ledger"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(ledger).toHaveLength(contenders.length * 2);
    expect(ledger.every(({ outcome }) => outcome === "taken")).toBe(true);
    let inUse = 0;
    const usage = ledger.map(({ delta }) => (inUse += delta));
    expect(Math.max(...usage)).toBeLessThanOrEqual(BUDGET);
    expect(Math.max(...usage)).toBeGreaterThan(8);
  }, 30_000);

  it("passes over a waiter that was killed", async () => {
    const holder = liveShell();
    await takeBuildTurn(holder.pid, {}, deps());
    const killed = contend(16);
    await writeFile(join(dataDir, "go"), "");
    while ((await queued()) === 0) await Bun.sleep(10);
    killed.kill("SIGKILL");
    await killed.exited;
    holder.kill();
    await holder.exited;
    expect(await takeBuildTurn(liveShell().pid, { cores: 8 }, deps())).toBe("taken");
  }, 10_000);
});

describe("build-turn arguments", () => {
  it("reads the shell pid and the cores, and rejects anything else", () => {
    expect(parseShellPid(["--pid", "4242", "--cores", "8"])).toBe(4242);
    expect(parseShellPid(["--pid", "$$"])).toBeNull();
    expect(parseShellPid([])).toBeNull();
    expect(parseCores(["--pid", "4242", "--cores", "8"])).toBe(8);
    expect(parseCores(["--pid", "4242"])).toBeNull();
    expect(parseCores(["--cores", "0"])).toBeNull();
  });
});
