import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  withEmbedTurns,
  indexingInTurns,
  embedTurnLockPath,
  ORPHANED_TMP_FILE_AFTER_MS,
  liveEmbedRuns,
  resolveEmbedLockWaitMs,
  formatWaitMessage,
  EmbedTurnTimeoutError,
  EMBED_LOCK_WAIT_MS,
  EMBED_WAITING_TICKETS_DIR,
  EMBED_LIVE_RUNS_DIR,
  EMBED_TURN_ABANDONED_AFTER_MS,
  EMBED_TICKET_HEARTBEAT_LOST_AFTER_MS,
  EMBED_RUN_HEARTBEAT_LOST_AFTER_MS,
  type EmbedTurnsOptions,
} from "../../src/commands/embed-lock.js";
import { acquirePidFileLock } from "../../src/commands/sync-lock.js";
import { liveEmbedHolder } from "../../src/llm/concept-provider.js";
import { runSync, syncInTurns } from "../../src/commands/sync.js";
import { handleSyncProject } from "../../src/tools/sync-project.js";
import { FileWatcher, type WatchFn } from "../../src/watcher.js";
import type { VectorStore } from "../../src/types.js";
import type { EmbeddingClient } from "../../src/types.js";

const DEAD_PID = 999_999;
const FAST_POLL_MS = 2;

let dataDir: string;
let alivePids: Set<number>;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "brain-embed-turns-"));
  alivePids = new Set();
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const jsonFilesIn = (dir: string): string[] =>
  existsSync(join(dataDir, dir)) ? readdirSync(join(dataDir, dir)).filter((n) => n.endsWith(".json")) : [];
const waitingTickets = (): string[] => jsonFilesIn(EMBED_WAITING_TICKETS_DIR);
const liveRunRecords = (): string[] => jsonFilesIn(EMBED_LIVE_RUNS_DIR);

function processOptions(pid: number, overrides: Partial<EmbedTurnsOptions> = {}): EmbedTurnsOptions {
  alivePids.add(pid);
  return { dataDir, root: `/project-${pid}`, pid, isAlive: (p) => alivePids.has(p), pollMs: FAST_POLL_MS, ...overrides };
}

function fakeClock(start = 1_000_000) {
  let t = start;
  const slept: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      slept.push(ms);
      t += ms;
    },
    slept,
    elapsed: () => t - start,
  };
}

const neverSleeps = async (): Promise<void> => {
  throw new Error("a batch that should not have waited slept");
};

async function untilTicketsWaiting(count: number): Promise<void> {
  while (waitingTickets().length !== count) await new Promise((r) => setTimeout(r, 1));
}

function writeTicket(ticket: { pid: number; runLastServedAt: number; createdAt: number; heartbeatAt: number }): void {
  mkdirSync(join(dataDir, EMBED_WAITING_TICKETS_DIR), { recursive: true });
  const id = `planted-${ticket.pid}`;
  writeFileSync(
    join(dataDir, EMBED_WAITING_TICKETS_DIR, `${ticket.pid}-${id}.json`),
    JSON.stringify({ id, root: "/planted", ...ticket })
  );
}

function writeRunRecord(pid: number, heartbeatAt: number): void {
  mkdirSync(join(dataDir, EMBED_LIVE_RUNS_DIR), { recursive: true });
  writeFileSync(
    join(dataDir, EMBED_LIVE_RUNS_DIR, `${pid}-planted.json`),
    JSON.stringify({ id: "planted", pid, root: "/planted", heartbeatAt })
  );
}

function interleavingRuns(batchesPerRun: Record<string, number>) {
  const remaining = { ...batchesPerRun };
  const served: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const othersStillOwedABatch = (name: string): number =>
    Object.entries(remaining).filter(([other, left]) => other !== name && left > 0).length;

  const run = (name: string, pid: number) =>
    withEmbedTurns(processOptions(pid), async (turns) => {
      const batches = remaining[name];
      for (let i = 0; i < batches; i++) {
        await turns.take(async () => {
          remaining[name]--;
          maxInFlight = Math.max(maxInFlight, ++inFlight);
          served.push(name);
          await untilTicketsWaiting(othersStillOwedABatch(name));
          inFlight--;
        });
      }
    });

  return { run, served, maxInFlight: () => maxInFlight };
}

async function untilServed(served: string[], count: number): Promise<void> {
  while (served.length < count) await new Promise((r) => setTimeout(r, 1));
}

describe("withEmbedTurns — runs sharing the embedder", () => {
  it("alternates two runs batch by batch instead of finishing one first", async () => {
    const { run, served, maxInFlight } = interleavingRuns({ a: 3, b: 3 });

    const a = run("a", 101);
    await untilServed(served, 1);
    const b = run("b", 102);
    await Promise.all([a, b]);

    expect(served).toEqual(["a", "b", "a", "b", "a", "b"]);
    expect(maxInFlight()).toBe(1);
    expect(existsSync(embedTurnLockPath(dataDir))).toBe(false);
    expect(waitingTickets()).toEqual([]);
    expect(liveRunRecords()).toEqual([]);
  });

  it("serves three runs round-robin, and lets a short run leave while a long one continues", async () => {
    const { run, served, maxInFlight } = interleavingRuns({ long: 4, b: 2, c: 2 });

    const long = run("long", 101);
    await untilServed(served, 1);
    const b = run("b", 102);
    await untilTicketsWaiting(1);
    await new Promise((r) => setTimeout(r, 5));
    const c = run("c", 103);
    await Promise.all([long, b, c]);

    expect(served).toEqual(["long", "b", "c", "long", "b", "c", "long", "long"]);
    expect(maxInFlight()).toBe(1);
  });

  it("announces the wait once per run, naming who is embedding", async () => {
    const announced: Array<number | null> = [];
    let finishFirstBatch!: () => void;
    const firstBatchFinished = new Promise<void>((resolve) => (finishFirstBatch = resolve));
    let firstBatchStarted!: () => void;
    const started = new Promise<void>((resolve) => (firstBatchStarted = resolve));

    const a = withEmbedTurns(processOptions(101), (turns) =>
      turns.take(async () => {
        firstBatchStarted();
        await firstBatchFinished;
      })
    );
    await started;
    const b = withEmbedTurns(processOptions(102, { onFirstWait: (pid) => announced.push(pid) }), async (turns) => {
      for (let i = 0; i < 3; i++) await turns.take(async () => {});
    });
    while (announced.length === 0) await new Promise((r) => setTimeout(r, 1));
    finishFirstBatch();
    await Promise.all([a, b]);

    expect(announced).toEqual([101]);
    expect(formatWaitMessage(101)).toContain("(pid 101)");
  });

  it("does not delay a run that is alone", async () => {
    let waited = false;
    let batches = 0;

    await withEmbedTurns(
      processOptions(101, { sleep: neverSleeps, onFirstWait: () => (waited = true) }),
      async (turns) => {
        for (let i = 0; i < 5; i++) {
          await turns.take(async () => {
            batches++;
            expect(waitingTickets()).toEqual([]);
          });
        }
      }
    );

    expect(batches).toBe(5);
    expect(waited).toBe(false);
  });

  it("frees the turn when a batch throws", async () => {
    await withEmbedTurns(processOptions(101, { sleep: neverSleeps }), async (turns) => {
      await expect(
        turns.take(async () => {
          throw new Error("embedder exploded");
        })
      ).rejects.toThrow("embedder exploded");
      expect(existsSync(embedTurnLockPath(dataDir))).toBe(false);
      expect(await turns.take(async () => "next batch")).toBe("next batch");
    });
  });

  it("removes its presence record when the run throws", async () => {
    await expect(
      withEmbedTurns(processOptions(101), async () => {
        expect(liveRunRecords()).toHaveLength(1);
        throw new Error("sync failed");
      })
    ).rejects.toThrow("sync failed");

    expect(liveRunRecords()).toEqual([]);
  });
});

describe("withEmbedTurns — crashed or wedged peers", () => {
  it("takes over the turn of a holder that died mid-batch", async () => {
    await acquirePidFileLock(embedTurnLockPath(dataDir), { pid: DEAD_PID, isAlive: () => true });

    const result = await withEmbedTurns(processOptions(101, { sleep: neverSleeps }), (turns) =>
      turns.take(async () => "embedded")
    );

    expect(result).toBe("embedded");
  });

  it("lets exactly one of several runs at a time through a dead holder's turn", async () => {
    await acquirePidFileLock(embedTurnLockPath(dataDir), { pid: DEAD_PID, isAlive: () => true });
    let inFlight = 0;
    let maxInFlight = 0;
    let embedded = 0;

    await Promise.all(
      [11, 12, 13, 14, 15].map((pid) =>
        withEmbedTurns(processOptions(pid), (turns) =>
          turns.take(async () => {
            maxInFlight = Math.max(maxInFlight, ++inFlight);
            await new Promise((r) => setTimeout(r, 5));
            inFlight--;
            embedded++;
          })
        )
      )
    );

    expect(embedded).toBe(5);
    expect(maxInFlight).toBe(1);
  });

  it("is not held back by the ticket of a waiter that died", async () => {
    writeTicket({ pid: DEAD_PID, runLastServedAt: 0, createdAt: 1, heartbeatAt: Date.now() });

    const result = await withEmbedTurns(processOptions(101, { sleep: neverSleeps }), (turns) =>
      turns.take(async () => "embedded")
    );

    expect(result).toBe("embedded");
    expect(waitingTickets()).toEqual([]);
  });

  it("skips a waiter at the head of the queue that stopped polling, once its heartbeat is lost", async () => {
    const clock = fakeClock();
    const stoppedPid = 4242;
    alivePids.add(stoppedPid);
    writeTicket({ pid: stoppedPid, runLastServedAt: 0, createdAt: 1, heartbeatAt: clock.now() });

    const result = await withEmbedTurns(processOptions(101, { ...clock, pollMs: 1_000 }), (turns) =>
      turns.take(async () => "embedded")
    );

    expect(result).toBe("embedded");
    expect(clock.elapsed()).toBeGreaterThan(EMBED_TICKET_HEARTBEAT_LOST_AFTER_MS);
    expect(clock.elapsed()).toBeLessThan(EMBED_TICKET_HEARTBEAT_LOST_AFTER_MS + 5_000);
  });

  it("fails the batch with a clear error when its turn never comes within the wait", async () => {
    const clock = fakeClock();
    const wedgedPid = 4242;
    alivePids.add(wedgedPid);
    await acquirePidFileLock(embedTurnLockPath(dataDir), { pid: wedgedPid, isAlive: () => true, now: clock.now });
    const announced: Array<number | null> = [];
    let embedded = false;

    const failure = await withEmbedTurns(
      processOptions(101, { ...clock, pollMs: 100, perBatchWaitMs: 1_000, onFirstWait: (pid) => announced.push(pid) }),
      (turns) =>
        turns
          .take(async () => {
            embedded = true;
          })
          .catch((err: unknown) => err)
    );

    expect(failure).toBeInstanceOf(EmbedTurnTimeoutError);
    expect((failure as EmbedTurnTimeoutError).aheadPid).toBe(wedgedPid);
    expect((failure as Error).message).toMatch(/waited 1s for a turn to embed .*\(pid 4242\).*BRAIN_EMBED_LOCK_WAIT_MS/);
    expect(embedded).toBe(false);
    expect(clock.elapsed()).toBe(1_000);
    expect(announced).toEqual([wedgedPid]);
    expect(waitingTickets()).toEqual([]);
  });

  it("takes over a turn that a live holder has kept past the abandonment age", async () => {
    const clock = fakeClock();
    const wedgedPid = 4242;
    alivePids.add(wedgedPid);
    await acquirePidFileLock(embedTurnLockPath(dataDir), { pid: wedgedPid, isAlive: () => true, now: clock.now });

    const result = await withEmbedTurns(
      processOptions(101, { ...clock, pollMs: 10_000, perBatchWaitMs: EMBED_LOCK_WAIT_MS }),
      (turns) => turns.take(async () => "embedded")
    );

    expect(result).toBe("embedded");
    expect(clock.elapsed()).toBeGreaterThan(EMBED_TURN_ABANDONED_AFTER_MS);
    expect(clock.elapsed()).toBeLessThan(EMBED_LOCK_WAIT_MS);
  });
});

describe("withEmbedTurns — a batch longer than the abandonment age", () => {
  it("is not taken over while its holder is alive and refreshing the turn", async () => {
    let t = 1_000_000;
    const now = () => t;
    const sleepLettingTimersFire = async (ms: number) => {
      t += ms;
      await new Promise((r) => setTimeout(r, 4));
    };
    let finishLongBatch!: () => void;
    const longBatchFinished = new Promise<void>((resolve) => (finishLongBatch = resolve));
    let longBatchStarted!: () => void;
    const started = new Promise<void>((resolve) => (longBatchStarted = resolve));
    let intruded = false;

    const holder = withEmbedTurns(processOptions(101, { now, turnRefreshMs: 1 }), (turns) =>
      turns.take(async () => {
        longBatchStarted();
        await longBatchFinished;
      })
    );
    await started;

    const waiter = await withEmbedTurns(
      processOptions(102, {
        now,
        sleep: sleepLettingTimersFire,
        pollMs: 30_000,
        perBatchWaitMs: 3 * EMBED_TURN_ABANDONED_AFTER_MS,
      }),
      (turns) =>
        turns
          .take(async () => {
            intruded = true;
          })
          .catch((err: unknown) => err)
    );
    finishLongBatch();
    await holder;

    expect(intruded).toBe(false);
    expect(waiter).toBeInstanceOf(EmbedTurnTimeoutError);
    expect((waiter as EmbedTurnTimeoutError).waitedMs).toBeGreaterThan(EMBED_TURN_ABANDONED_AFTER_MS);
  });
});

describe("withEmbedTurns — a refresh in flight when the batch ends", () => {
  it("never brings the released turn lock back", async () => {
    await withEmbedTurns(processOptions(101, { turnRefreshMs: 1 }), async (turns) => {
      for (let i = 0; i < 150; i++) {
        await turns.take(() => new Promise((r) => setTimeout(r, 3)));
        await new Promise((r) => setTimeout(r, 5));
        expect(existsSync(embedTurnLockPath(dataDir))).toBe(false);
      }
    });
  });
});

describe("tmp files left by crashed writers", () => {
  const plantTmp = (dir: string, name: string, ageMs: number): string => {
    mkdirSync(join(dataDir, dir), { recursive: true });
    const file = join(dataDir, dir, name);
    writeFileSync(file, "{");
    const writtenAt = (Date.now() - ageMs) / 1000;
    utimesSync(file, writtenAt, writtenAt);
    return file;
  };

  it("are removed once older than a minute, and left alone while a writer may still rename them", async () => {
    const oldTicketTmp = plantTmp(EMBED_WAITING_TICKETS_DIR, "1-a.json.x.tmp", ORPHANED_TMP_FILE_AFTER_MS + 5_000);
    const freshTicketTmp = plantTmp(EMBED_WAITING_TICKETS_DIR, "1-b.json.y.tmp", 1_000);
    const oldRunTmp = plantTmp(EMBED_LIVE_RUNS_DIR, "1-a.json.x.tmp", ORPHANED_TMP_FILE_AFTER_MS + 5_000);
    const freshRunTmp = plantTmp(EMBED_LIVE_RUNS_DIR, "1-b.json.y.tmp", 1_000);

    await withEmbedTurns({ dataDir, root: "/a" }, (turns) => turns.take(async () => {}));
    await liveEmbedRuns(dataDir);

    expect(existsSync(oldTicketTmp)).toBe(false);
    expect(existsSync(oldRunTmp)).toBe(false);
    expect(existsSync(freshTicketTmp)).toBe(true);
    expect(existsSync(freshRunTmp)).toBe(true);
  });
});

describe("indexing-run presence", () => {
  it("reports a run as live between its batches, when nobody holds the turn", async () => {
    expect(await liveEmbedHolder(dataDir)).toBeNull();

    await withEmbedTurns({ dataDir, root: "/a" }, async (turns) => {
      await turns.take(async () => {});
      expect(existsSync(embedTurnLockPath(dataDir))).toBe(false);
      expect(await liveEmbedHolder(dataDir)).toBe(process.pid);
      await turns.take(async () => {});
      expect(await liveEmbedHolder(dataDir)).toBe(process.pid);
    });

    expect(await liveEmbedHolder(dataDir)).toBeNull();
  });

  it("treats the record of a dead run as nobody and removes it", async () => {
    writeRunRecord(DEAD_PID, Date.now());

    expect(await liveEmbedHolder(dataDir)).toBeNull();
    expect(liveRunRecords()).toEqual([]);
  });

  it("treats a record whose heartbeat is lost as nobody, even with a live pid", async () => {
    const now = Date.now();
    writeRunRecord(process.pid, now - EMBED_RUN_HEARTBEAT_LOST_AFTER_MS - 1);

    expect(await liveEmbedRuns(dataDir, { now: () => now })).toEqual([]);
  });

  it("re-stamps its record while the run lasts", async () => {
    const clock = fakeClock();

    await withEmbedTurns(processOptions(101, { now: clock.now, runHeartbeatMs: 1 }), async () => {
      const [first] = await liveEmbedRuns(dataDir, { isAlive: () => true, now: clock.now });
      await clock.sleep(60_000);
      await new Promise((r) => setTimeout(r, 30));
      const [later] = await liveEmbedRuns(dataDir, { isAlive: () => true, now: clock.now });
      expect(later.heartbeatAt - first.heartbeatAt).toBe(60_000);
    });
  });
});

describe("takingTurns — the gated embedding client", () => {
  class CountingClient implements EmbeddingClient {
    readonly dim = 3;
    readonly model = "fake-model";
    #calls = 0;
    resets = 0;
    constructor(private readonly onEmbed: () => Promise<void>) {}
    async embed(texts: string[]): Promise<number[][] | null> {
      this.#calls++;
      await this.onEmbed();
      return texts.map(() => [this.#calls, 0, 0]);
    }
    async isAvailable(): Promise<boolean> {
      return this.#calls >= 0;
    }
    reset(): void {
      this.resets++;
    }
  }

  it("embeds under the turn and forwards everything else to the real client", async () => {
    const heldDuringEmbed: boolean[] = [];
    const client = new CountingClient(async () => {
      heldDuringEmbed.push(existsSync(embedTurnLockPath(dataDir)));
    });

    await withEmbedTurns(processOptions(101), async (turns) => {
      const gated = turns.takingTurns(client);

      expect(gated.dim).toBe(3);
      expect(gated.model).toBe("fake-model");
      expect(await gated.isAvailable()).toBe(true);
      expect(await gated.embed(["x", "y"])).toEqual([[1, 0, 0], [1, 0, 0]]);
      gated.reset?.();
    });

    expect(heldDuringEmbed).toEqual([true]);
    expect(client.resets).toBe(1);
    expect(existsSync(embedTurnLockPath(dataDir))).toBe(false);
  });

  it("never lets two runs' clients embed at the same time", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const slowEmbed = async () => {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
    };

    await Promise.all(
      [101, 102, 103].map((pid) =>
        withEmbedTurns(processOptions(pid), async (turns) => {
          const gated = turns.takingTurns(new CountingClient(slowEmbed));
          for (let i = 0; i < 4; i++) await gated.embed(["chunk"]);
        })
      )
    );

    expect(maxInFlight).toBe(1);
  });
});

function memoryStore(): VectorStore {
  return {
    ensureTable: async () => {},
    upsert: async () => {},
    batchReplace: async () => {},
    search: async () => [],
    deleteBySource: async () => {},
    listModules: async () => [],
    getModuleChunks: async () => [],
    countChunks: async () => 0,
    optimize: async () => {},
    buildIndexes: async () => {},
    hybridSearch: async () => [],
    getChunkById: async () => null,
    assertDim: async () => {},
  } as VectorStore;
}

function overlapCountingClient(): EmbeddingClient & { maxInFlight: () => number; calls: () => number } {
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  return {
    dim: 4,
    model: "fake-model",
    embed: async (texts) => {
      calls++;
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return texts.map(() => [0.1, 0.1, 0.1, 0.1]);
    },
    isAvailable: async () => true,
    maxInFlight: () => maxInFlight,
    calls: () => calls,
  };
}

async function withEnv<T>(vars: Record<string, string>, body: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await body();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function holdingTheTurnAsAnotherRun<T>(body: () => Promise<T>): Promise<T> {
  const held = await acquirePidFileLock(embedTurnLockPath(dataDir), { pid: process.pid });
  try {
    return await body();
  } finally {
    await held?.release();
  }
}

function capturingConsole() {
  const original = { log: console.log, error: console.error };
  const logged: string[] = [];
  const errored: string[] = [];
  console.log = (...args: unknown[]) => void logged.push(args.join(" "));
  console.error = (...args: unknown[]) => void errored.push(args.join(" "));
  return { logged, errored, restore: () => Object.assign(console, original) };
}

describe("runSync through the gate", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "brain-embed-turns-root-"));
    for (let i = 0; i < 12; i++) writeFileSync(join(root, `file-${i}.md`), `# File ${i}\n\ncontent ${i}`);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const concurrentBatches = { BRAIN_EMBED_CONCURRENCY: "4", BRAIN_EMBED_BATCH_SIZE: "1" };

  it("keeps one batch in flight even when the run asks for concurrent batches", async () => {
    const ungated = overlapCountingClient();
    const gated = overlapCountingClient();

    await withEnv(concurrentBatches, async () => {
      await runSync({ root, projectId: "ungated", store: memoryStore(), embeddings: ungated });
      rmSync(join(root, ".project-brain"), { recursive: true, force: true });
      const result = await indexingInTurns(dataDir, root, gated, (embeddings) =>
        runSync({ root, projectId: "gated", store: memoryStore(), embeddings })
      );
      expect(result.embedFailed).toBe(0);
      expect(result.ingested).toBe(12);
    });

    expect(ungated.maxInFlight()).toBeGreaterThan(1);
    expect(gated.calls()).toBeGreaterThan(1);
    expect(gated.maxInFlight()).toBe(1);
  });

  it("leaves the client ungated when no data dir is given", async () => {
    const client = overlapCountingClient();

    await indexingInTurns(undefined, root, client, async (embeddings) => {
      expect(embeddings).toBe(client);
    });

    expect(readdirSync(dataDir)).toEqual([]);
  });
});

describe("a turn that never comes — what each entry point does with it", () => {
  const embedsOneBatch: Parameters<typeof syncInTurns>[0]["syncRoot"] = async (_root, _changedOnly, turns) => {
    await turns!.take(async () => {});
    return 0;
  };

  it("fails a foreground sync with exit 1 and an error line", async () => {
    const output = capturingConsole();
    try {
      const exitCode = await holdingTheTurnAsAnotherRun(() =>
        syncInTurns({ dataDir, root: "/a", changedOnly: false, syncRoot: embedsOneBatch, turns: { perBatchWaitMs: 0 } })
      );

      expect(exitCode).toBe(1);
      expect(output.errored.join("\n")).toMatch(/^Error: waited 0s for a turn to embed/);
    } finally {
      output.restore();
    }
  });

  it("lets a hook's --changed-only sync exit 0 with one line, so conceptualize still runs", async () => {
    const output = capturingConsole();
    try {
      const exitCode = await holdingTheTurnAsAnotherRun(() =>
        syncInTurns({ dataDir, root: "/a", changedOnly: true, syncRoot: embedsOneBatch, turns: { perBatchWaitMs: 0 } })
      );

      expect(exitCode).toBe(0);
      expect(output.errored).toEqual([]);
      expect(output.logged.filter((line) => line.startsWith("sync: skipped /a"))).toHaveLength(1);
      expect(output.logged.join("\n")).toContain("its next commit syncs again");
    } finally {
      output.restore();
    }
  });

  it("passes the sync's own exit code through when its batches got their turns", async () => {
    const exitCode = await syncInTurns({ dataDir, root: "/a", changedOnly: false, syncRoot: async () => 7 });

    expect(exitCode).toBe(7);
  });

  it("turns into an error result of the sync_project tool", async () => {
    const embedsThroughDeps = async (opts: { embeddings: EmbeddingClient }) => {
      await opts.embeddings.embed(["chunk"]);
      return { ingested: 1 };
    };
    const deps = { projectRoot: "/a", store: {}, embeddings: overlapCountingClient(), embedTurnsDataDir: dataDir } as any;

    const result = await withEnv({ BRAIN_EMBED_LOCK_WAIT_MS: "0" }, () =>
      holdingTheTurnAsAnotherRun(() => handleSyncProject({ project: "p" }, deps, undefined, embedsThroughDeps as any))
    );

    expect(result.isError).toBe(true);
    expect((result.structuredContent as any).code).toBe("EMBED_TURN_TIMEOUT");
  });
});

describe("the MCP server's own indexing", () => {
  it("sync_project embeds under the turn", async () => {
    const heldDuringEmbed: boolean[] = [];
    const embedsThroughDeps = async (opts: { embeddings: EmbeddingClient }) => {
      await opts.embeddings.embed(["chunk"]);
      return { ingested: 1 };
    };
    const client: EmbeddingClient = {
      dim: 4,
      embed: async (texts) => {
        heldDuringEmbed.push(existsSync(embedTurnLockPath(dataDir)));
        return texts.map(() => [0, 0, 0, 0]);
      },
      isAvailable: async () => true,
    };
    const deps = { projectRoot: "/a", store: {}, embeddings: client, embedTurnsDataDir: dataDir } as any;

    const result = await handleSyncProject({ project: "p" }, deps, undefined, embedsThroughDeps as any);

    expect((result.structuredContent as any).ingested).toBe(1);
    expect(heldDuringEmbed).toEqual([true]);
  });

  it("the watcher embeds under the turn", async () => {
    const root = mkdtempSync(join(tmpdir(), "brain-embed-turns-watch-"));
    writeFileSync(join(root, "a.md"), "# A\n\nalpha");
    const heldDuringEmbed: boolean[] = [];
    const client: EmbeddingClient = {
      dim: 4,
      model: "fake-model",
      embed: async (texts) => {
        heldDuringEmbed.push(existsSync(embedTurnLockPath(dataDir)));
        return texts.map(() => [0.1, 0.1, 0.1, 0.1]);
      },
      isAvailable: async () => true,
    };
    let emit: (filename: string) => void = () => {};
    const watchFn: WatchFn = (_root, onEvent) => {
      emit = onEvent;
      return { close: () => {} };
    };
    const watcher = new FileWatcher({
      root,
      projectId: "demo",
      store: memoryStore(),
      embeddings: client,
      debounceMs: 5,
      watchFn,
      embedTurnsDataDir: dataDir,
    });

    try {
      watcher.start();
      emit("a.md");
      await new Promise((r) => setTimeout(r, 50));
      await watcher.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    expect(heldDuringEmbed.length).toBeGreaterThan(0);
    expect(heldDuringEmbed.every(Boolean)).toBe(true);
    expect(existsSync(embedTurnLockPath(dataDir))).toBe(false);
  });
});

describe("resolveEmbedLockWaitMs", () => {
  it("reads BRAIN_EMBED_LOCK_WAIT_MS and falls back on junk", () => {
    expect(resolveEmbedLockWaitMs({ BRAIN_EMBED_LOCK_WAIT_MS: "1000" })).toBe(1000);
    expect(resolveEmbedLockWaitMs({ BRAIN_EMBED_LOCK_WAIT_MS: "0" })).toBe(0);
    expect(resolveEmbedLockWaitMs({ BRAIN_EMBED_LOCK_WAIT_MS: "soon" })).toBe(EMBED_LOCK_WAIT_MS);
    expect(resolveEmbedLockWaitMs({})).toBe(EMBED_LOCK_WAIT_MS);
  });
});
