import { describe, it, expect } from "bun:test";
import { handleSearchCode } from "../../src/tools/search-code.js";

describe("search_code", () => {
  it("returns fts hits as structuredContent", async () => {
    const deps = { store: { ftsSearch: async () => [{ id: "a", content: "x", source: "a.ts", module: "src", score: 1 }] } } as any;
    const r = await handleSearchCode({ project: "p", query: "chargeCard", limit: 5 }, deps);
    expect((r.structuredContent as any).results.length).toBe(1);
  });
  it.each([
    [0, true, "PROJECT_NOT_FOUND"],
    [3, undefined, undefined],
  ])("with no hits and %p indexed chunks, isError is %p", async (chunks, isError, code) => {
    const deps = { store: { ftsSearch: async () => [], countChunks: async () => chunks } } as any;
    const r = await handleSearchCode({ project: "p", query: "chargeCard" }, deps);
    expect(r.isError).toBe(isError);
    expect((r.structuredContent as any).code).toBe(code);
    expect((r.structuredContent as any).results).toEqual([]);
  });
  it("reports unsupported when store lacks ftsSearch", async () => {
    const r = await handleSearchCode({ project: "p", query: "x" }, { store: {} } as any);
    expect(r.isError).toBe(true);
    expect((r.structuredContent as any).code).toBe("FTS_UNSUPPORTED");
  });
});
