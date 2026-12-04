import { beforeAll, describe, expect, it, mock } from "bun:test";
import { join } from "node:path";

type Denial = { id: string; at: number; tool: string; summary: string; category: "user" | "classifier" | "rule" | "hook"; reason: string; agentId?: string; retried?: true };
type Row = { key: string; cells: { spans: { text: string }[] }[] };

interface BlockedModule {
  markRetried(list: Denial[], call: { tool: string; summary: string; agentId?: string; at: number }): Denial[];
  rowsBlocked(part: { list: Denial[]; turnStartedAt: number }, ctx: { width: number; accent: string; isOpen: (key: string, byDefault: boolean) => boolean }): Row[];
  headerBlocked(part: { list: Denial[]; turnStartedAt: number }, now: number): { text: string }[];
}

const HOOKS = join(import.meta.dir, "../../templates/claude-tui/activity-pane/hooks");

let blocked: BlockedModule;
beforeAll(async () => {
  mock.module("claude-code", () => ({ atom: (_ref: unknown, initial: unknown) => ({ initial }), read: async () => undefined, update: async () => undefined }));
  mock.module("react/jsx-dev-runtime", () => ({ jsxDEV: () => null, Fragment: "fragment" }));
  blocked = (await import(join(HOOKS, "feat-blocked.tsx"))) as BlockedModule;
});

const denial = (id: string, at: number, extra: Partial<Denial> = {}): Denial => ({ id, at, tool: "Agent", summary: "sonnet: file picker", category: "hook", reason: "resend", agentId: "a1", ...extra });
const text = (rows: Row[]) => rows.map(row => row.cells.map(cell => cell.spans.map(one => one.text).join("")).join("")).join("\n");

describe("activity pane blocked calls", () => {
  it("marks the newest matching hook denial retried once the same call goes through", () => {
    const list = [denial("d1", 1_000), denial("d2", 2_000)];
    const after = blocked.markRetried(list, { tool: "Agent", summary: "sonnet: file picker", agentId: "a1", at: 3_000 });
    expect(after.map(one => one.retried)).toEqual([undefined, true]);
  });

  it("leaves the list as it was for another call, another loop, a non-hook denial, or one past the window", () => {
    const list = [denial("d1", 1_000), denial("d2", 1_000, { category: "classifier" })];
    for (const call of [
      { tool: "Bash", summary: "sonnet: file picker", agentId: "a1", at: 2_000 },
      { tool: "Agent", summary: "other", agentId: "a1", at: 2_000 },
      { tool: "Agent", summary: "sonnet: file picker", at: 2_000 },
      { tool: "Agent", summary: "sonnet: file picker", agentId: "a1", at: 1_000 + 11 * 60_000 },
    ]) expect(blocked.markRetried(list, call)).toBe(list);
  });

  it("counts only standing denials, shows retried ones dimmed, and starts closed when none stand", () => {
    const part = { list: [denial("d1", 1_000, { retried: true }), denial("d2", 1_000, { retried: true })], turnStartedAt: 0 };
    const closed = blocked.rowsBlocked(part, { width: 80, accent: "purple", isOpen: (_key, byDefault) => byDefault });
    expect(closed).toHaveLength(1);
    expect(text(closed)).toContain("Bloqueos · 0 · ↻ 2 reintentadas");
    const opened = text(blocked.rowsBlocked(part, { width: 80, accent: "purple", isOpen: () => true }));
    expect(opened).toContain("↻ Agent  sonnet: file picker · reintentada");
    expect(opened).not.toContain("resend");
    expect(blocked.headerBlocked(part, 2_000)).toEqual([]);
  });
});
