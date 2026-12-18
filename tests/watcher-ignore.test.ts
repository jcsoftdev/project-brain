/**
 * The watcher must not wake a sync for writes under `.claude/`: agents keep
 * whole worktrees there, so every edit in one would otherwise schedule a sync
 * of the parent checkout.
 */
import { describe, it, expect } from "bun:test";
import { FileWatcher, type WatchFn } from "../src/watcher.js";

describe("watcher ignores .claude/", () => {
  const root = "/repo";

  /** Emit `events`, let the debounce fire, and count the syncs it started. */
  async function syncsFor(events: string[]): Promise<number> {
    let emit: (filename: string) => void = () => {};
    const watchFn: WatchFn = (_root, onEvent) => {
      emit = onEvent;
      return { close: () => {} };
    };
    let syncs = 0;
    const watcher = new FileWatcher({
      root,
      projectId: "watch-ignore",
      syncBatch: async () => {
        syncs++;
      },
      debounceMs: 5,
      watchFn,
    });
    watcher.start();
    for (const event of events) emit(event);
    await new Promise((r) => setTimeout(r, 50));
    await watcher.stop();
    return syncs;
  }

  it("starts no sync for writes inside an agent worktree", async () => {
    expect(
      await syncsFor([".claude/worktrees/agent-x/README.md", ".claude/worktrees/agent-x/src/a.ts"])
    ).toBe(0);
  });

  it("still syncs an ordinary project file", async () => {
    expect(await syncsFor(["a.md"])).toBe(1);
  });
});
