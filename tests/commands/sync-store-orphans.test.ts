/**
 * Regression: chunks in the vector store whose file the manifest does not know
 * must be removed by a full sync, and a reindex must rebuild the table from
 * scratch. Real-world failure: after `reindex` the store held 43,892 chunks
 * against 19,844 in the manifest and search returned excluded directories.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { VECTOR_DIM } from "../../src/constants.js";
import { isKnowledgeId, knowledgeId } from "../../src/store/knowledge.js";
import { vacuumDb } from "../../src/indexer/vacuum.js";
import type { EmbeddingClient, VectorStore, Chunk, SearchResult } from "../../src/types.js";

function makeStore(): VectorStore & { data: Map<string, Chunk[]>; dropped: string[] } {
  const data = new Map<string, Chunk[]>();
  const dropped: string[] = [];
  return {
    data,
    dropped,
    ensureTable: async () => {},
    upsert: async (project, chunks) => {
      data.set(project, [...(data.get(project) ?? []), ...chunks]);
    },
    search: async (): Promise<SearchResult[]> => [],
    hybridSearch: async (): Promise<SearchResult[]> => [],
    deleteBySource: async (project, source) => {
      data.set(project, (data.get(project) ?? []).filter((c) => c.source !== source));
    },
    deleteProject: async (project) => {
      dropped.push(project);
      return data.delete(project);
    },
    listSources: async (project) => [
      ...new Set((data.get(project) ?? []).filter((c) => !isKnowledgeId(c.id)).map((c) => c.source)),
    ],
    listKnowledge: async (project) =>
      (data.get(project) ?? []).filter((c) => isKnowledgeId(c.id)).map(({ vector: _v, ...rest }) => rest),
    listModules: async () => [],
    getModuleChunks: async () => [],
    countChunks: async (project) => (data.get(project) ?? []).length,
    optimize: async () => {},
    batchReplace: async (project, sources, chunks) => {
      const kept = (data.get(project) ?? []).filter((c) => !sources.includes(c.source));
      data.set(project, [...kept, ...chunks]);
    },
    buildIndexes: async () => {},
    getChunkById: async (): Promise<Chunk | null> => null,
    assertDim: async () => {},
  };
}

const mockEmbeddings: EmbeddingClient = {
  dim: VECTOR_DIM,
  embed: async (texts) => texts.map(() => new Array(VECTOR_DIM).fill(0.1)),
  isAvailable: async () => true,
};

const sourcesOf = (store: ReturnType<typeof makeStore>, project: string) =>
  new Set((store.data.get(project) ?? []).map((c) => c.source));

const orphanChunk = (source: string): Chunk => ({
  id: `orphan-${source}`,
  content: "orphan",
  source,
  module: "orphan",
  vector: new Array(VECTOR_DIM).fill(0.1),
  content_hash: "x",
  updated_at: 0,
} as Chunk);

describe("store orphans", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "brain-store-orphans-"));
    await writeFile(join(dir, "keep.md"), "# Keep\n\nKept content.");
    await mkdir(join(dir, "vendor"), { recursive: true });
    await writeFile(join(dir, "vendor", "gone.md"), "# Gone\n\nVendored content.");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reindex drops chunks of files newly excluded by .gitignore", async () => {
    const store = makeStore();
    const { runSync } = await import("../../src/commands/sync.js");
    await runSync({ root: dir, projectId: "p", store, embeddings: mockEmbeddings });
    expect(sourcesOf(store, "p")).toContain("vendor/gone.md");

    await writeFile(join(dir, ".gitignore"), "vendor/\n");
    const { runReindex } = await import("../../src/commands/reindex.js");
    await runReindex({ root: dir, projectId: "p", store, embeddings: mockEmbeddings });

    expect(store.dropped).toEqual(["p"]);
    expect(sourcesOf(store, "p")).toContain("keep.md");
    expect(sourcesOf(store, "p")).not.toContain("vendor/gone.md");
  });

  it("a full sync deletes store rows the manifest never knew", async () => {
    const store = makeStore();
    const { runSync } = await import("../../src/commands/sync.js");
    await runSync({ root: dir, projectId: "p", store, embeddings: mockEmbeddings });
    await store.upsert("p", [orphanChunk("node_modules/ghost/index.js")]);

    await runSync({ root: dir, projectId: "p", store, embeddings: mockEmbeddings });

    expect(sourcesOf(store, "p")).not.toContain("node_modules/ghost/index.js");
    expect(sourcesOf(store, "p")).toContain("keep.md");
  });

  it("an incremental sync never deletes store rows", async () => {
    const store = makeStore();
    const { runSync } = await import("../../src/commands/sync.js");
    await runSync({ root: dir, projectId: "p", store, embeddings: mockEmbeddings });
    await store.upsert("p", [orphanChunk("node_modules/ghost/index.js")]);

    await runSync({
      root: dir,
      projectId: "p",
      store,
      embeddings: mockEmbeddings,
      changedFiles: [join(dir, "keep.md")],
    });

    expect(sourcesOf(store, "p")).toContain("node_modules/ghost/index.js");
    expect(sourcesOf(store, "p")).toContain("vendor/gone.md");
  });
});

describe("knowledge notes", () => {
  let dir: string;
  const note = (source: string): Chunk => ({
    ...orphanChunk(source),
    id: knowledgeId(source, "abcdef0123456789"),
    content: `note about ${source}`,
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "brain-knowledge-"));
    await writeFile(join(dir, "keep.md"), "# Keep\n\nKept content.");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("survive a full sync even with a non-file source", async () => {
    const store = makeStore();
    const { runSync } = await import("../../src/commands/sync.js");
    await runSync({ root: dir, projectId: "p", store, embeddings: mockEmbeddings });
    await store.upsert("p", [note("decision-log"), note("keep.md")]);

    await runSync({ root: dir, projectId: "p", store, embeddings: mockEmbeddings });

    expect(sourcesOf(store, "p")).toContain("decision-log");
    expect(sourcesOf(store, "p")).toContain("keep.md");
  });

  it("survive a reindex, re-embedded with the reindex's client", async () => {
    const store = makeStore();
    const { runSync } = await import("../../src/commands/sync.js");
    await runSync({ root: dir, projectId: "p", store, embeddings: mockEmbeddings });
    await store.upsert("p", [note("decision-log"), note("keep.md")]);

    const embedded: string[][] = [];
    const embeddings: EmbeddingClient = {
      ...mockEmbeddings,
      embed: async (texts) => {
        embedded.push(texts);
        return texts.map(() => new Array(VECTOR_DIM).fill(0.5));
      },
    };
    const { runReindex } = await import("../../src/commands/reindex.js");
    await runReindex({ root: dir, projectId: "p", store, embeddings });

    const notes = (store.data.get("p") ?? []).filter((c) => isKnowledgeId(c.id));
    expect(notes.map((n) => n.id).sort()).toEqual([note("decision-log").id, note("keep.md").id].sort());
    expect(notes.every((n) => n.vector[0] === 0.5)).toBe(true);
  });

  it("are written to a backup file when re-embedding fails", async () => {
    const store = makeStore();
    const { runSync } = await import("../../src/commands/sync.js");
    await runSync({ root: dir, projectId: "p", store, embeddings: mockEmbeddings });
    await store.upsert("p", [note("decision-log")]);

    let calls = 0;
    const embeddings: EmbeddingClient = {
      ...mockEmbeddings,
      embed: async (texts) => (++calls === 1 ? texts.map(() => new Array(VECTOR_DIM).fill(0.1)) : null),
    };
    const { runReindex } = await import("../../src/commands/reindex.js");
    await runReindex({ root: dir, projectId: "p", store, embeddings });

    const backup = JSON.parse(await Bun.file(join(dir, ".project-brain", "knowledge-backup.json")).text());
    expect(backup.map((b: Chunk) => b.source)).toEqual(["decision-log"]);
  });
});

describe("vacuumDb", () => {
  it("reports false instead of throwing when another connection holds the file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "brain-vacuum-"));
    const path = join(dir, "t.db");
    const holder = new Database(path);
    holder.run("CREATE TABLE t (a INTEGER)");
    holder.run("BEGIN IMMEDIATE");
    const other = new Database(path);
    try {
      expect(vacuumDb(other)).toBe(false);
    } finally {
      other.close();
      holder.run("ROLLBACK");
      holder.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns true on an idle database", () => {
    const db = new Database(":memory:");
    expect(vacuumDb(db)).toBe(true);
    db.close();
  });
});
