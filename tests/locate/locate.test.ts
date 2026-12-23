import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import type { FileSymbols, GraphStore } from "../../src/graph/store.js";
import type { LlmClient } from "../../src/llm/client.js";
import { buildFileMap } from "../../src/locate/file-map.js";
import { buildLocatePrompt, locateFiles } from "../../src/locate/locate.js";
import { handleLocate } from "../../src/tools/locate.js";
import type { ToolDeps } from "../../src/types.js";

const file = (path: string, ...names: string[]): FileSymbols => ({
  path,
  symbols: names.map((name, i) => ({ name, start_line: i * 10 + 1 })),
});
const INDEXED = [
  file("src/atomic-write.ts", "writeFileAtomic"),
  file("src/hooks/scoped-tests.ts", "reachedTests", "scopedTestsOutput"),
  file("tests/hooks/scoped-tests.test.ts", "helper"),
];
const noLikely = async () => [];
const answering = (reply: string): LlmClient & { prompts: string[] } => {
  const prompts: string[] = [];
  return { prompts, complete: async (p) => (prompts.push(p), reply) };
};
const failing: LlmClient = { complete: async () => { throw new Error("claude -p timed out after 20s"); } };

describe("buildFileMap", () => {
  it("lists each implementation file with its symbols and leaves tests out", async () => {
    const map = await buildFileMap(INDEXED, noLikely);
    expect(map.text).toBe("src/atomic-write.ts: writeFileAtomic\nsrc/hooks/scoped-tests.ts: reachedTests, scopedTestsOutput");
    expect(map.truncated).toBe(false);
  });

  it("asks for likely files only when the map does not fit, and keeps those first", async () => {
    let asked = 0;
    const likely = async () => (asked++, ["src/z.ts"]);
    const many = [...Array.from({ length: 20 }, (_, i) => file(`src/a${i}.ts`, "x")), file("src/z.ts", "x")];
    expect((await buildFileMap(many, likely)).truncated).toBe(false);
    expect(asked).toBe(0);

    const cut = await buildFileMap(many, likely, 60);
    expect(asked).toBe(1);
    expect(cut.truncated).toBe(true);
    expect(cut.files[0]!.path).toBe("src/z.ts");
    expect(cut.text.length).toBeLessThanOrEqual(60);
  });
});

describe("locateFiles", () => {
  const locate = async (reply: string) =>
    (await locateFiles("q", await buildFileMap(INDEXED, noLikely), answering(reply))).map((f) => f.path);

  it("keeps the model's order and drops paths that are not in the map", async () => {
    expect(await locate('["src/hooks/scoped-tests.ts", "src/made-up.ts", "src/atomic-write.ts"]')).toEqual([
      "src/hooks/scoped-tests.ts", "src/atomic-write.ts",
    ]);
  });
  it("reads a fenced reply, a symbol suffix and repeats", async () => {
    expect(await locate('```json\n["src/atomic-write.ts: writeFileAtomic", "src/atomic-write.ts"]\n```')).toEqual(["src/atomic-write.ts"]);
  });
  it.each(["I cannot tell.", "[not json]", "[1, null]"])("finds nothing in %p", async (reply) => {
    expect(await locate(reply)).toEqual([]);
  });
  it("puts the question after the map so the map stays a cacheable prefix", () => {
    const prompt = buildLocatePrompt("MAP", "QUESTION");
    expect(prompt.indexOf("MAP")).toBeLessThan(prompt.indexOf("QUESTION"));
  });
});

describe("handleLocate", () => {
  const deps = {
    projectId: "demo",
    graph: { symbolsByFile: () => INDEXED } as unknown as GraphStore,
    embeddings: { dim: 1, model: "locate-test", embed: async () => [[0.1]], isAvailable: async () => true },
    store: {
      assertDim: async () => {},
      hybridSearch: async () => [
        { id: "1", content: "readme", source: "README.md", module: "m", score: 0.9 },
        { id: "2", content: "atomic", source: "src/atomic-write.ts", module: "m", score: 0.8 },
      ],
    },
  } as unknown as ToolDeps;
  const ask = async (llm: LlmClient, project?: string) =>
    (await handleLocate({ question: "where do we write files", project }, deps, llm)).structuredContent as Record<string, any>;

  it("answers with the model's files and where their symbols start", async () => {
    expect(await ask(answering('["src/hooks/scoped-tests.ts"]'))).toEqual({
      files: [{ path: "src/hooks/scoped-tests.ts", symbols: ["reachedTests:1", "scopedTestsOutput:11"] }],
      mode: "model",
      project: "demo",
    });
  });
  it.each([["fails", failing, "timed out"], ["names nothing known", answering("[]"), "no indexed file"]] as const)(
    "falls back to the local search, code only, when the model %s",
    async (_, llm, reason) => {
      const out = await ask(llm);
      expect(out.mode).toBe("search");
      expect(out.files).toEqual([{ path: "src/atomic-write.ts", symbols: ["writeFileAtomic:1"] }]);
      expect(out.note).toContain(reason);
    }
  );
  it("sends names only, never file contents", async () => {
    const llm = answering('["src/atomic-write.ts"]');
    await ask(llm);
    expect(llm.prompts).toHaveLength(1);
    expect(llm.prompts[0]).not.toContain("tests/hooks");
  });
  it("never hands file contents to a configured reranker, even when falling back", async () => {
    let calls = 0;
    const reranker = { rerank: async () => (calls++, null) };
    const out = (await handleLocate({ question: "where do we write files" }, { ...deps, reranker } as unknown as ToolDeps, failing))
      .structuredContent as Record<string, any>;
    expect(out.mode).toBe("search");
    expect(calls).toBe(0);
  });
  it("reports an unknown project without calling the model", async () => {
    const llm = answering("[]");
    expect((await ask(llm, "ghost")).code).toBe("PROJECT_NOT_FOUND");
    expect(llm.prompts).toHaveLength(0);
  });
});
