import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LanceDbStore, OTHER_PROCESS_WRITES_VISIBLE_AFTER_SECONDS } from "../../src/store/lancedb.js";
import { VECTOR_DIM } from "../../src/constants.js";
import type { Chunk } from "../../src/types.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "pb-crossproc-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function chunk(id: string): Chunk {
  return {
    id,
    vector: new Array(VECTOR_DIM).fill(0.1),
    content: id,
    source: `${id}.md`,
    module: "core",
    content_hash: id,
    updated_at: Date.now(),
  };
}

describe("a long-lived store sees rows another connection wrote", () => {
  it("reads them once the consistency interval has passed", async () => {
    const server = new LanceDbStore(dir);
    await server.ensureTable("proj");
    await server.upsert("proj", [chunk("first")]);
    expect(await server.countChunks("proj")).toBe(1);

    const backgroundSync = new LanceDbStore(dir);
    await backgroundSync.upsert("proj", [chunk("second")]);

    await Bun.sleep(OTHER_PROCESS_WRITES_VISIBLE_AFTER_SECONDS * 1000 + 100);
    expect(await server.countChunks("proj")).toBe(2);
  });

  it("lists a module another connection added after the list was cached", async () => {
    const server = new LanceDbStore(dir);
    await server.ensureTable("proj");
    await server.upsert("proj", [chunk("first")]);
    expect(await server.listModules("proj")).toEqual(["core"]);

    const backgroundSync = new LanceDbStore(dir);
    await backgroundSync.upsert("proj", [{ ...chunk("second"), module: "watcher" }]);

    await Bun.sleep(OTHER_PROCESS_WRITES_VISIBLE_AFTER_SECONDS * 1000 + 100);
    expect(await server.listModules("proj")).toEqual(["core", "watcher"]);
  });
});
