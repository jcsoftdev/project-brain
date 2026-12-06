/** Same scenarios as sync-store-orphans, against the real file-backed LanceDbStore. */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { join } from "node:path";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { LanceDbStore } from "../../src/store/lancedb.js";
import { knowledgeId } from "../../src/store/knowledge.js";
import { readTableMeta } from "../../src/store/meta.js";
import type { EmbeddingClient } from "../../src/types.js";

const DIM = 8;
const embeddings: EmbeddingClient = {
  dim: DIM,
  model: "fake",
  embed: async (texts) => texts.map(() => new Array(DIM).fill(0.3)),
  isAvailable: async () => true,
};

describe("reindex against the real LanceDbStore", () => {
  let root: string;
  let dbPath: string;
  let store: LanceDbStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "brain-reindex-lance-root-"));
    dbPath = await mkdtemp(join(tmpdir(), "brain-reindex-lance-db-"));
    store = new LanceDbStore(dbPath);
    await writeFile(join(root, "keep.md"), "# Keep\n\nKept content.");
    await mkdir(join(root, "vendor"), { recursive: true });
    await writeFile(join(root, "vendor", "gone.md"), "# Gone\n\nVendored content.");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(dbPath, { recursive: true, force: true });
  });

  it("drops out-of-scope files, keeps knowledge notes, recreates table and meta", async () => {
    const { runSync } = await import("../../src/commands/sync.js");
    const { runReindex } = await import("../../src/commands/reindex.js");
    await runSync({ root, projectId: "p", store, embeddings });
    const hash = "0123456789abcdef";
    await store.upsert("p", [
      {
        id: knowledgeId("decision-log", hash),
        vector: new Array(DIM).fill(0.1),
        content: "we chose X over Y",
        source: "decision-log",
        module: "notes",
        content_hash: hash,
        updated_at: 1,
      },
    ]);
    expect(await store.listSources("p")).toContain("vendor/gone.md");
    expect(await store.listSources("p")).not.toContain("decision-log");

    await writeFile(join(root, ".gitignore"), "vendor/\n");
    await runReindex({ root, projectId: "p", store, embeddings });

    const sources = await store.listSources("p");
    expect(sources).toContain("keep.md");
    expect(sources).not.toContain("vendor/gone.md");
    const notes = await store.listKnowledge("p");
    expect(notes.map((n) => n.id)).toEqual([knowledgeId("decision-log", hash)]);
    expect(notes[0].content).toBe("we chose X over Y");
    expect(await readTableMeta(dbPath, "p")).toMatchObject({ model: "fake", dim: DIM });
  });
});
