import { describe, expect, it } from "bun:test";
import { alternateKinds, balancedPool, isImplementationSource } from "../../src/retrieval/source-kinds.js";
import type { SearchResult } from "../../src/types.js";

const hit = (source: string, score: number): SearchResult => ({ id: source, content: source, source, module: "m", score });
const keepOrder = (group: SearchResult[], limit: number) => group.slice(0, limit);
const sources = (results: SearchResult[]) => results.map((r) => r.source);
const code = (n: number, from: number) => Array.from({ length: n }, (_, i) => hit(`src/c${i}.ts`, from - i * 0.01));
const docs = (n: number, from: number) => Array.from({ length: n }, (_, i) => hit(`docs/d${i}.md`, from - i * 0.01));

describe("isImplementationSource", () => {
  it.each(["src/a.ts", "lib/main.rs", ".github/workflows/ci.yml", "src/latest/release.py", "src/contest.py", "src/Latest.java"])("accepts %s", (s) => {
    expect(isImplementationSource(s)).toBe(true);
  });
  it.each(["README.md", "docs/a.pdf", "concept:src.md", "tests/a.test.ts", "src/a.spec.ts", "meeting-note", "pkg/test_auth.py", "conftest.py",
    "MyAppTests/Login.swift", "Api.Tests/User.cs", "app/LoginTest.java", "e2e/login.ts"])("rejects %s", (s) => {
    expect(isImplementationSource(s)).toBe(false);
  });
});

describe("balancedPool", () => {
  it("reserves two thirds for the implementation when docs outrank it", () => {
    const pool = balancedPool([...docs(50, 0.9), ...code(50, 0.4)], 30);
    expect(pool).toHaveLength(30);
    expect(pool.filter((r) => isImplementationSource(r.source))).toHaveLength(20);
  });
  it("hands unused slots to the other kind", () => {
    expect(balancedPool(docs(50, 0.9), 30)).toHaveLength(30);
    expect(balancedPool(code(50, 0.9), 30)).toHaveLength(30);
    expect(balancedPool([...docs(2, 0.9), ...code(50, 0.4)], 30)).toHaveLength(30);
    expect(balancedPool([...docs(50, 0.9), ...code(2, 0.4)], 30)).toHaveLength(30);
  });
  it("keeps the ranked order", () => {
    const ranked = [hit("a.md", 0.9), hit("a.ts", 0.8), hit("b.md", 0.7), hit("b.ts", 0.6)];
    expect(balancedPool(ranked, 10)).toEqual(ranked);
  });
});

describe("alternateKinds", () => {
  it("leads with three of the best-scored kind, then two of the other", () => {
    expect(sources(alternateKinds([...code(4, 0.9), ...docs(4, 0.5)], 6, keepOrder))).toEqual([
      "src/c0.ts", "src/c1.ts", "src/c2.ts", "docs/d0.md", "docs/d1.md", "src/c3.ts",
    ]);
    expect(sources(alternateKinds([...docs(4, 0.9), ...code(4, 0.5)], 5, keepOrder))).toEqual([
      "docs/d0.md", "docs/d1.md", "docs/d2.md", "src/c0.ts", "src/c1.ts",
    ]);
  });
  it("fills every slot from one kind when the other is empty", () => {
    expect(alternateKinds(code(9, 0.9), 7, keepOrder)).toHaveLength(7);
    expect(alternateKinds([], 7, keepOrder)).toEqual([]);
  });
});
