import { expect, test } from "bun:test";
import { openGraphDb } from "../../src/graph/db.js";
import { GraphStore, type SymbolInput } from "../../src/graph/store.js";

const symbol = (name: string, start_line: number): SymbolInput => ({
  name, kind: "function", signature: "", start_line, end_line: start_line + 1, edges: [],
});

test("symbolsByFile groups by path, in line order, with an overloaded name once", () => {
  const graph = new GraphStore(openGraphDb(":memory:"));
  graph.replaceFile("src/b.ts", "typescript", "h", 0, [symbol("late", 30), symbol("early", 2), symbol("late", 9)]);
  graph.replaceFile("src/a.ts", "typescript", "h", 0, [symbol("only", 1)]);
  graph.replaceFile("src/empty.ts", "typescript", "h", 0, []);
  expect(graph.symbolsByFile()).toEqual([
    { path: "src/a.ts", symbols: [{ name: "only", start_line: 1 }] },
    { path: "src/b.ts", symbols: [{ name: "early", start_line: 2 }, { name: "late", start_line: 9 }] },
  ]);
  graph.close();
});
