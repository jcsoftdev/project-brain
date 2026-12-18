import { describe, it, expect } from "bun:test";
import { FileWatcher, type WatchFn } from "../src/watcher.js";
import { encodeChangedFiles, parseWatchSyncRequest, watchSyncArgs } from "../src/commands/watch-sync.js";

function fakeWatch(): { watchFn: WatchFn; emit: (filename: string) => void } {
  let emit: (filename: string) => void = () => {};
  return {
    watchFn: (_root, onEvent) => {
      emit = onEvent;
      return { close: () => {} };
    },
    emit: (filename) => emit(filename),
  };
}

describe("watcher hands its batches to a separate sync", () => {
  it("passes one debounced batch with every changed file", async () => {
    const { watchFn, emit } = fakeWatch();
    const batches: string[][] = [];
    const watcher = new FileWatcher({
      root: "/repo",
      projectId: "demo",
      debounceMs: 5,
      watchFn,
      syncBatch: async (changedFiles) => {
        batches.push(changedFiles);
      },
    });

    watcher.start();
    emit("a.md");
    emit("src/b.ts");
    emit("a.md");
    await new Promise((r) => setTimeout(r, 50));
    await watcher.stop();

    expect(batches).toEqual([["a.md", "src/b.ts"]]);
  });

  it("waits for a running batch before stop() resolves", async () => {
    const { watchFn, emit } = fakeWatch();
    let finished = false;
    const watcher = new FileWatcher({
      root: "/repo",
      projectId: "demo",
      debounceMs: 5,
      watchFn,
      syncBatch: async () => {
        await new Promise((r) => setTimeout(r, 40));
        finished = true;
      },
    });

    watcher.start();
    emit("a.md");
    await new Promise((r) => setTimeout(r, 15));
    await watcher.stop();

    expect(finished).toBe(true);
  });
});

describe("watch-sync request", () => {
  it("round-trips root, project and changed files through argv and stdin", () => {
    const [command, ...args] = watchSyncArgs("/repo", "demo");
    expect(command).toBe("watch-sync");
    expect(parseWatchSyncRequest(args, encodeChangedFiles(["a.md", "dir with space/b.ts"]))).toEqual({
      root: "/repo",
      projectId: "demo",
      changedFiles: ["a.md", "dir with space/b.ts"],
    });
  });

  it("rejects a request without a project", () => {
    expect(parseWatchSyncRequest(["/repo"], "a.md")).toBeNull();
  });
});
