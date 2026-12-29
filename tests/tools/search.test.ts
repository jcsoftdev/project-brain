import { describe, it, expect } from "bun:test";
import { handleSearch } from "../../src/tools/search.js";
import { VECTOR_DIM } from "../../src/constants.js";
import type { VectorStore, EmbeddingClient, SearchResult } from "../../src/types.js";
import type { Reranker } from "../../src/rerank/jev.js";

const mockResults: SearchResult[] = [
  { id: "a::0", content: "auth uses JWT", source: "auth.ts", module: "auth", score: 0.95 },
  { id: "b::0", content: "billing stripe", source: "billing.ts", module: "billing", score: 0.80 },
];

function makeMockStore(results: SearchResult[] = mockResults): VectorStore {
  return {
    ensureTable: async () => {},
    upsert: async () => {},
    search: async () => results,
    hybridSearch: async () => results,
    deleteBySource: async () => {},
    listModules: async () => ["auth", "billing"],
    getModuleChunks: async () => [],
    countChunks: async () => 10,
    optimize: async () => {},
    batchReplace: async () => {},
    buildIndexes: async () => {},
    getChunkById: async () => null,
    assertDim: async () => {},
    ftsSearch: async () => results,
  };
}

function makeMockEmbeddings(available = true): EmbeddingClient {
  return {
    dim: VECTOR_DIM,
    // Distinct model per variant: the query-embedding cache is keyed by
    // (model, query) and shared as a module singleton across this whole
    // test file — without a distinguishing model, available/unavailable
    // mocks sharing the same query text (e.g. "test") would collide.
    model: available ? "mock-available" : "mock-unavailable",
    embed: async (texts) =>
      available ? texts.map(() => new Array(VECTOR_DIM).fill(0.1)) : null,
    isAvailable: async () => available,
  };
}

describe("search_context tool", () => {
  it("returns search results on success", async () => {
    const result = await handleSearch(
      { project: "demo", query: "auth flow", limit: 10 },
      { store: makeMockStore(), embeddings: makeMockEmbeddings() }
    );
    expect(result.isError).toBeFalsy();
    const data = JSON.parse(result.content[0].text);
    expect(data.results.length).toBeGreaterThan(0);
    // new shape: chunk_id + source + score
    expect(data.results[0].chunk_id).toBe("a::0");
    expect(data.results[0].source).toBe("auth.ts");
    expect(data.results[0].score).toBe(0.95);
  });

  it("degrades to the lexical floor (not isError) when embeddings unavailable", async () => {
    const result = await handleSearch(
      { project: "demo", query: "anything" },
      { store: makeMockStore(), embeddings: makeMockEmbeddings(false) }
    );
    expect(result.isError).toBeFalsy();
    const data = JSON.parse(result.content[0].text);
    expect(data.degraded).toBe(true);
    expect(data.mode).toBe("lexical");
    expect(data.results.length).toBeGreaterThan(0);
  });

  it("returns empty results when an indexed project has no match", async () => {
    const result = await handleSearch(
      { project: "demo", query: "test" },
      { store: makeMockStore([]), embeddings: makeMockEmbeddings() }
    );
    expect(result.isError).toBeFalsy();
    const data = JSON.parse(result.content[0].text);
    expect(data.results).toEqual([]);
  });

  it.each([true, false])("reports a project with no index as an error (embeddings available: %p)", async (available) => {
    const store = { ...makeMockStore([]), countChunks: async () => 0 };
    const result = await handleSearch({ project: "ghost", query: "test" }, { store, embeddings: makeMockEmbeddings(available) });
    expect(result.isError).toBe(true);
    const data = JSON.parse(result.content[0].text);
    expect(data.code).toBe("PROJECT_NOT_FOUND");
    expect(data.error).toContain("ghost");
  });

  it("returns at most `limit` results however many candidates are fused", async () => {
    const result = await handleSearch(
      { project: "demo", query: "test", limit: 1 },
      { store: makeMockStore(), embeddings: makeMockEmbeddings() }
    );
    expect(JSON.parse(result.content[0].text).results).toHaveLength(1);
  });

  it("keeps the implementation in the results when docs and tests outrank it", async () => {
    const hit = (source: string, score: number): SearchResult => ({
      id: source, content: `body of ${source}`, source, module: "m", score,
    });
    const crowded = [
      ...Array.from({ length: 40 }, (_, i) => hit(`docs/page-${i}.md`, 0.99 - i * 0.001)),
      ...Array.from({ length: 40 }, (_, i) => hit(`tests/case-${i}.test.ts`, 0.9 - i * 0.001)),
      hit("src/budget.ts", 0.5),
    ];
    const result = await handleSearch(
      { project: "demo", query: "where is the budget decided", limit: 10 },
      { store: makeMockStore(crowded), embeddings: makeMockEmbeddings() }
    );
    const sources = JSON.parse(result.content[0].text).results.map((r: { source: string }) => r.source);
    expect(sources.slice(0, 5)).toContain("src/budget.ts");
    expect(sources[0]).toBe("docs/page-0.md");
  });

  it("clamps limit 0 to the minimum (1) instead of mmr silently returning empty results", async () => {
    const store = makeMockStore();
    store.hybridSearch = async () => mockResults;

    const result = await handleSearch(
      { project: "demo", query: "test", limit: 0 },
      { store, embeddings: makeMockEmbeddings() }
    );

    // Pre-fix: mmr(kept, 0, lambda) returns [] because `picked.length < k`
    // is `0 < 0` = false on the very first iteration — limit 0 silently
    // produced empty results instead of being rejected/clamped.
    const data = JSON.parse(result.content[0].text);
    expect(result.isError).toBeFalsy();
    expect(data.results.length).toBeGreaterThan(0);
  });

  it("clamps a negative limit to the minimum (1) instead of unpredictable mmr behavior", async () => {
    const store = makeMockStore();
    store.hybridSearch = async () => mockResults;

    const result = await handleSearch(
      { project: "demo", query: "test", limit: -5 },
      { store, embeddings: makeMockEmbeddings() }
    );

    const data = JSON.parse(result.content[0].text);
    expect(result.isError).toBeFalsy();
    expect(data.results.length).toBeGreaterThan(0);
  });

  it("clamps a limit above 50 down to 50", async () => {
    const store = makeMockStore();
    store.hybridSearch = async () =>
      Array.from({ length: 200 }, (_, i) => ({ id: `${i}`, content: `c${i}`, source: `src/f${i}.ts`, module: "m", score: 0.9 }));

    const result = await handleSearch(
      { project: "demo", query: "test", limit: 500 },
      { store, embeddings: makeMockEmbeddings() }
    );

    expect(JSON.parse(result.content[0].text).results).toHaveLength(50);
  });
});

describe("handleSearch — embeddingsFor per-project resolver", () => {
  const SENTINEL_DIM = 42;

  function makeSentinelClient(): EmbeddingClient {
    return {
      dim: SENTINEL_DIM,
      model: "sentinel-model",
      embed: async (texts) => texts.map(() => new Array(SENTINEL_DIM).fill(0.9)),
      isAvailable: async () => true,
    };
  }

  it("uses embeddingsFor(project) when provided — hybridSearch receives vector from resolved client", async () => {
    const sentinel = makeSentinelClient();
    let capturedVector: number[] | null = null;

    const store = makeMockStore();
    store.hybridSearch = async (_project, vector, _text, _topK) => {
      capturedVector = vector;
      return mockResults;
    };

    await handleSearch(
      { project: "myproj", query: "auth flow" },
      {
        store,
        embeddings: makeMockEmbeddings(), // default — should NOT be used
        embeddingsFor: async (project) => {
          expect(project).toBe("myproj");
          return sentinel;
        },
      }
    );

    // The vector passed to hybridSearch must come from the sentinel (dim=42, value=0.9)
    expect(capturedVector).not.toBeNull();
    expect(capturedVector!.length).toBe(SENTINEL_DIM);
    expect(capturedVector![0]).toBeCloseTo(0.9);
  });

  it("falls back to deps.embeddings when embeddingsFor is absent (back-compat)", async () => {
    let capturedVector: number[] | null = null;
    const defaultDim = VECTOR_DIM;

    const store = makeMockStore();
    store.hybridSearch = async (_project, vector, _text, _topK) => {
      capturedVector = vector;
      return mockResults;
    };

    await handleSearch(
      { project: "myproj", query: "auth flow" },
      {
        store,
        embeddings: makeMockEmbeddings(), // value = 0.1, dim = VECTOR_DIM
        // embeddingsFor absent
      }
    );

    expect(capturedVector).not.toBeNull();
    expect(capturedVector!.length).toBe(defaultDim);
    expect(capturedVector![0]).toBeCloseTo(0.1);
  });

  it("degrades to the lexical floor when resolved client embed returns null", async () => {
    const nullClient: EmbeddingClient = {
      dim: 768,
      model: "unavailable-model",
      embed: async () => null,
      isAvailable: async () => false,
    };

    const result = await handleSearch(
      { project: "myproj", query: "test" },
      {
        store: makeMockStore(),
        embeddings: makeMockEmbeddings(),
        embeddingsFor: async () => nullClient,
      }
    );

    expect(result.isError).toBeFalsy();
    const data = JSON.parse(result.content[0].text);
    expect(data.degraded).toBe(true);
    expect(data.mode).toBe("lexical");
  });
});

describe("handleSearch — lexical floor (embeddings unavailable)", () => {
  it("calls store.ftsSearch with the expanded query and an enlarged topK", async () => {
    const store = makeMockStore();
    const spy = { query: null as any, topK: null as any };
    store.ftsSearch = async (_project, query, topK) => {
      spy.query = query;
      spy.topK = topK;
      return mockResults;
    };

    await handleSearch(
      { project: "demo", query: "getUserAuth", limit: 5 },
      { store, embeddings: makeMockEmbeddings(false) }
    );

    // query-expand appends split/synonym terms — expanded query must still
    // contain the raw original query text.
    expect(spy.query).toContain("getUserAuth");
    expect(spy.query).toContain("auth");
    expect(spy.topK).toBeGreaterThan(5);
  });

  it("returns empty results (not an error) when ftsSearch finds nothing", async () => {
    const store = makeMockStore([]);
    store.ftsSearch = async () => [];

    const result = await handleSearch(
      { project: "demo", query: "nonexistent", limit: 5 },
      { store, embeddings: makeMockEmbeddings(false) }
    );

    expect(result.isError).toBeFalsy();
    const data = JSON.parse(result.content[0].text);
    expect(data.results).toEqual([]);
    expect(data.degraded).toBe(true);
    expect(data.mode).toBe("lexical");
  });

  it("includes a human-readable note explaining the degraded mode", async () => {
    const result = await handleSearch(
      { project: "demo", query: "test" },
      { store: makeMockStore(), embeddings: makeMockEmbeddings(false) }
    );
    const data = JSON.parse(result.content[0].text);
    expect(typeof data.note).toBe("string");
    expect(data.note.length).toBeGreaterThan(0);
  });

  it("does not call hybridSearch on the degraded path", async () => {
    const store = makeMockStore();
    let hybridCalled = false;
    store.hybridSearch = async () => {
      hybridCalled = true;
      return mockResults;
    };

    await handleSearch(
      { project: "demo", query: "test" },
      { store, embeddings: makeMockEmbeddings(false) }
    );

    expect(hybridCalled).toBe(false);
  });

  it("caps degraded results at `limit`, mirroring the vector path's mmr cap", async () => {
    const manyResults: SearchResult[] = Array.from({ length: 8 }, (_, i) => ({
      id: `r${i}::0`,
      content: `distinct content block number ${i} about topic ${i}`,
      source: `file${i}.ts`,
      module: "mod",
      score: 0.9 - i * 0.01,
    }));
    const store = makeMockStore();
    store.ftsSearch = async () => manyResults;

    const result = await handleSearch(
      { project: "demo", query: "test", limit: 2 },
      { store, embeddings: makeMockEmbeddings(false) }
    );

    const data = JSON.parse(result.content[0].text);
    // Pre-fix: the lexical branch only capped by SEARCH_TOKEN_BUDGET,
    // ignoring `limit` entirely — this would return more than 2 results.
    expect(data.results.length).toBeLessThanOrEqual(2);
  });

  it("diversifies near-duplicate degraded results instead of letting them dominate", async () => {
    const dupeHeavy: SearchResult[] = [
      { id: "d0::0", content: "function handleAuth token validate session user login", source: "a.ts", module: "auth", score: 0.95 },
      { id: "d1::0", content: "function handleAuth token validate session user login", source: "b.ts", module: "auth", score: 0.94 },
      { id: "d2::0", content: "function handleAuth token validate session user login", source: "c.ts", module: "auth", score: 0.93 },
      { id: "d3::0", content: "completely unrelated billing invoice stripe payment charge", source: "d.ts", module: "billing", score: 0.90 },
    ];
    const store = makeMockStore();
    store.ftsSearch = async () => dupeHeavy;

    const result = await handleSearch(
      { project: "demo", query: "test", limit: 2 },
      { store, embeddings: makeMockEmbeddings(false) }
    );

    const data = JSON.parse(result.content[0].text);
    expect(data.results.length).toBeLessThanOrEqual(2);
    // mmr should prefer diversity over piling on near-identical top hits —
    // the distinct billing result should be surfaced over stacking dupes.
    const sources = data.results.map((r: any) => r.source);
    expect(sources).toContain("d.ts");
  });
});

describe("handleSearch — happy (vector) path regression guard", () => {
  it("does not include degraded or mode fields when embeddings are available", async () => {
    const result = await handleSearch(
      { project: "demo", query: "auth flow", limit: 10 },
      { store: makeMockStore(), embeddings: makeMockEmbeddings() }
    );
    const data = JSON.parse(result.content[0].text);
    expect(data).not.toHaveProperty("degraded");
    expect(data).not.toHaveProperty("mode");
    expect(data).not.toHaveProperty("note");
  });
});

describe("handleSearch — query embedding cache", () => {
  it("second identical query does not call embed again (query cache)", async () => {
    let embedCalls = 0;
    const emb: EmbeddingClient = {
      dim: 3,
      model: "cache-test-model",
      async embed(texts) { embedCalls++; return texts.map(() => [1, 2, 3]); },
      isAvailable: async () => true,
    };
    const store = makeMockStore();
    const deps = { store, embeddings: emb };
    await handleSearch({ project: "p", query: "same question" }, deps);
    await handleSearch({ project: "p", query: "same question" }, deps);
    expect(embedCalls).toBe(1);
  });
});

describe("handleSearch — Jev reranker wiring", () => {
  it("reorders the vector pool by noul score before threshold+mmr when a reranker is injected", async () => {
    const store = makeMockStore(); // hybridSearch -> [auth.ts 0.95, billing.ts 0.80]
    const capturedCandidates: any[] = [];
    const reranker: Reranker = {
      rerank: async (query, candidates) => {
        expect(query).toBe("test");
        capturedCandidates.push(...candidates);
        // Flip relevance: billing.ts should now outrank auth.ts.
        return [0.3, 0.9];
      },
    };

    const result = await handleSearch(
      { project: "demo", query: "test", limit: 2 },
      { store, embeddings: makeMockEmbeddings(), reranker }
    );

    const data = JSON.parse(result.content[0].text);
    expect(data.results[0].source).toBe("billing.ts");
    expect(data.results[0].score).toBe(0.9);
    expect(capturedCandidates[0]).toEqual({ file: "auth.ts", content: "auth uses JWT" });
  });

  it("leaves the pool untouched when the reranker returns null (failure fallback)", async () => {
    const reranker: Reranker = { rerank: async () => null };

    const result = await handleSearch(
      { project: "demo", query: "test", limit: 2 },
      { store: makeMockStore(), embeddings: makeMockEmbeddings(), reranker }
    );

    const data = JSON.parse(result.content[0].text);
    expect(data.results[0].source).toBe("auth.ts");
    expect(data.results[0].score).toBe(0.95);
  });

  it("never calls rerank when no reranker is configured (no token = no call, identical order)", async () => {
    const result = await handleSearch(
      { project: "demo", query: "test", limit: 2 },
      { store: makeMockStore(), embeddings: makeMockEmbeddings() }
    );

    const data = JSON.parse(result.content[0].text);
    expect(data.results[0].source).toBe("auth.ts");
    expect(data.results[0].score).toBe(0.95);
  });

  it("reranks the lexical-floor pool too (degraded/no-embeddings branch)", async () => {
    const store = makeMockStore();
    store.ftsSearch = async () => mockResults;
    const reranker: Reranker = { rerank: async () => [0.25, 0.9] };

    const result = await handleSearch(
      { project: "demo", query: "test", limit: 2 },
      { store, embeddings: makeMockEmbeddings(false), reranker }
    );

    const data = JSON.parse(result.content[0].text);
    expect(data.results[0].source).toBe("billing.ts");
  });
});

describe("handleSearch adaptive output", () => {
  it("returns snippets with chunk_id, not full bodies + internal id", async () => {
    function deps() {
      return {
        embeddings: { dim: 4, async embed() { return [[0.1, 0.2, 0.3, 0.4]]; }, async isAvailable() { return true; } } as any,
        store: {
          async hybridSearch() {
            return [{ id: "a", content: "function handleSearch() { return 1; }", source: "s.ts", module: "src", score: 0.9, symbol_name: "handleSearch", signature: "function handleSearch()" }];
          },
        } as any,
      } as any;
    }
    const res = await handleSearch({ project: "p", query: "handleSearch" }, deps());
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.results[0].chunk_id).toBe("a");
    expect(parsed.results[0]).not.toHaveProperty("id");
    expect(parsed.results[0].symbol).toBe("handleSearch");
  });
});
