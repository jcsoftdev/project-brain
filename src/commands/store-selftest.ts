import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LanceDbStore } from "../store/lancedb.js";
import type { Chunk } from "../types.js";

const PROJECT = "store-selftest";
const META = { model: "selftest", dim: 4 };

function chunk(id: string, vector: number[], content: string): Chunk {
  return { id, vector, content, source: `${id}.ts`, module: "selftest", content_hash: id, updated_at: 0 };
}

export async function runStoreSelfTest(): Promise<number> {
  const dir = await mkdtemp(join(tmpdir(), "pb-store-selftest-"));
  try {
    const store = new LanceDbStore(dir);
    await store.ensureTable(PROJECT, META);
    await store.upsert(PROJECT, [
      chunk("cores", [1, 0, 0, 0], "decide how many cores a build uses"),
      chunk("greeting", [0, 1, 0, 0], "say hello to the user"),
    ]);
    await store.buildIndexes(PROJECT);

    const checks = {
      count: (await store.countChunks(PROJECT)) === 2,
      vector: (await store.search(PROJECT, [1, 0, 0, 0], 1))[0]?.id === "cores",
      text: (await store.ftsSearch(PROJECT, "hello", 1))[0]?.id === "greeting",
      hybrid: (await store.hybridSearch(PROJECT, [1, 0, 0, 0], "cores", 1))[0]?.id === "cores",
    };
    const failed = Object.entries(checks).filter(([, passed]) => !passed).map(([name]) => name);
    if (failed.length > 0) throw new Error(`wrong result from: ${failed.join(", ")}`);
    return Object.keys(checks).length;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function execute(): Promise<void> {
  try {
    console.log(`STORE_OK ${await runStoreSelfTest()}`);
    process.exit(0);
  } catch (err) {
    console.error(`STORE_FAIL — ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}
