import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

/**
 * VACUUM needs an exclusive lock and no open transaction. A busy database is
 * an expected state (the MCP server keeps graph.db open), not a failure, so it
 * reports false instead of throwing.
 */
export function vacuumDb(db: Database): boolean {
  try {
    db.run("PRAGMA busy_timeout = 2000");
    db.run("VACUUM");
    return true;
  } catch (err) {
    console.warn(
      `[project-brain] skipped VACUUM: ${err instanceof Error ? err.message : String(err)}`
    );
    return false;
  }
}

export function vacuumFile(path: string): boolean {
  if (!existsSync(path)) return false;
  const db = new Database(path);
  try {
    return vacuumDb(db);
  } finally {
    db.close();
  }
}
