import { beforeAll, describe, expect, it, mock } from "bun:test";
import { join } from "node:path";

type RowRecord = { name: string; tokens: number; kind: "used" | "free" | "buffer" };
type Row = { key: string; cells: { spans: { text: string }[] }[] };

interface ContextModule {
  withSentSkills(rows: RowRecord[], sent: { chars: number } | undefined): { rows: RowRecord[]; unfiltered?: number };
  rowsContext(part: unknown, ctx: { width: number; accent: string; isOpen: (key: string, byDefault: boolean) => boolean }): Row[];
}

const HOOKS = join(import.meta.dir, "../../templates/claude-tui/activity-pane/hooks");

let context: ContextModule;
beforeAll(async () => {
  mock.module("claude-code", () => ({ atom: (_ref: unknown, initial: unknown) => ({ initial }), read: async () => undefined, update: async () => undefined }));
  mock.module("react/jsx-dev-runtime", () => ({ jsxDEV: () => null, Fragment: "fragment" }));
  context = (await import(join(HOOKS, "feat-context.tsx"))) as ContextModule;
});

const rows: RowRecord[] = [
  { name: "System prompt", tokens: 3_100, kind: "used" },
  { name: "Skills", tokens: 9_900, kind: "used" },
  { name: "Messages", tokens: 106_000, kind: "used" },
  { name: "Free space", tokens: 827_000, kind: "free" },
];
const sum = (list: RowRecord[]) => list.reduce((total, row) => total + row.tokens, 0);

describe("activity pane skills row", () => {
  it("sizes Skills by the listing that was sent and puts the rest back on Messages, keeping the total", () => {
    const sent = context.withSentSkills(rows, { chars: 1_410 });
    expect(sent.unfiltered).toBe(9_900);
    expect(sent.rows.find(row => row.name === "Skills")?.tokens).toBe(353);
    expect(sent.rows.find(row => row.name === "Messages")?.tokens).toBe(106_000 + 9_900 - 353);
    expect(sent.rows.find(row => row.name === "Free space")?.tokens).toBe(827_000);
    expect(sum(sent.rows)).toBe(sum(rows));
  });

  it("keeps the engine's rows before any listing was seen, or when the listing was not shortened", () => {
    expect(context.withSentSkills(rows, undefined)).toEqual({ rows });
    expect(context.withSentSkills(rows, { chars: 0 })).toEqual({ rows });
    expect(context.withSentSkills(rows, { chars: 9_900 * 4 })).toEqual({ rows });
  });

  it("names the unfiltered size on the Skills row", () => {
    const part = { breakdown: { rows, window: 1_000_000, total: 140_000, at: 0 }, compactions: { count: 0, lastAt: 0 }, usage: { window: 1_000_000 }, now: 0, skillListing: { chars: 1_410 } };
    const text = context.rowsContext(part, { width: 60, accent: "pink", isOpen: () => true }).map(row => row.cells.map(cell => cell.spans.map(one => one.text).join("")).join("")).join("\n");
    expect(text).toContain("Skills (sin filtro 9.9k)");
    expect(text).toMatch(/Skills \(sin filtro 9\.9k\)\s+353/);
  });
});
