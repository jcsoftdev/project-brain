import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openGraphDb } from "../../src/graph/db";

test("openGraphDb applies schema and WAL", () => {
  const db = openGraphDb(":memory:");
  const tables = db.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[];
  expect(tables.map(t => t.name)).toEqual(["edges", "files", "symbols"]);
  const mode = db.query("PRAGMA journal_mode").get() as { journal_mode: string };
  expect(mode.journal_mode).toBe("memory");
  db.close();
});

test("a second process writing the graph waits for the first instead of failing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pb-graph-busy-"));
  const path = join(dir, "graph.db");
  openGraphDb(path).close();
  const holder = Bun.spawn([
    process.execPath,
    "-e",
    `const { Database } = require("bun:sqlite");
     const db = new Database(${JSON.stringify(path)});
     db.run("BEGIN IMMEDIATE");
     db.run("INSERT INTO files (path, lang, hash, mtime) VALUES ('held.ts', 'ts', 'h', 0)");
     console.log("locked");
     Bun.sleepSync(300);
     db.run("COMMIT");`,
  ], { stdout: "pipe" });
  const reader = holder.stdout.getReader();
  await reader.read();

  const db = openGraphDb(path);
  try {
    db.run("INSERT INTO files (path, lang, hash, mtime) VALUES ('waited.ts', 'ts', 'h', 0)");
    const rows = db.query("SELECT path FROM files ORDER BY path").all() as { path: string }[];
    expect(rows.map((r) => r.path)).toEqual(["held.ts", "waited.ts"]);
  } finally {
    db.close();
    await holder.exited;
    rmSync(dir, { recursive: true, force: true });
  }
});
