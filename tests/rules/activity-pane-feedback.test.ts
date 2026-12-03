import { beforeAll, describe, expect, it, mock } from "bun:test";
import { join } from "node:path";

type FailureKind = "probe" | "error";
type CallLook = { tool: string; input?: unknown; output?: unknown; isRunning?: boolean; isErrored?: boolean; isInterrupted?: boolean };
type GroupTally = { ok: number; probes: number; errors: number; interrupted: number };

interface PaneModule {
  ICONS: Record<string, string>;
  summarize(input: Record<string, unknown>): string;
  failureKind(tool: string, input: Record<string, unknown>, output?: unknown): FailureKind;
  failureLine(tool: string, input: Record<string, unknown>): { kind: FailureKind; text: string; style: Record<string, unknown> };
  tallyCalls(calls: CallLook[]): GroupTally;
  tallyLine(tally: GroupTally): string;
}

const HOOKS = join(import.meta.dir, "../../templates/claude-tui/activity-pane/hooks");

let pane: PaneModule;
beforeAll(async () => {
  mock.module("claude-code", () => ({ atom: (_ref: unknown, initial: unknown) => ({ initial }), read: async () => undefined, update: async () => undefined }));
  mock.module("react/jsx-dev-runtime", () => ({ jsxDEV: () => null, Fragment: "fragment" }));
  pane = (await import(join(HOOKS, "register.tsx"))) as PaneModule;
});

const bash = (command: string) => ({ command });

describe("failureKind", () => {
  const cases: [string, string, Record<string, unknown>, FailureKind][] = [
    ["merge-base --is-ancestor after cd", "Bash", bash("cd '/repo' && git merge-base --is-ancestor 'fa65077' origin/main"), "probe"],
    ["cat-file -e", "Bash", bash("cd '/repo' && git cat-file -e origin/main:'odd/tasks/x.md'"), "probe"],
    ["git diff --quiet", "Bash", bash("git diff --quiet HEAD"), "probe"],
    ["rg at the end of a pipe", "Bash", bash("git log --oneline | rg fix"), "probe"],
    ["test -f", "Bash", bash("test -f package.json"), "probe"],
    ["bracket test", "Bash", bash("[ -d node_modules ]"), "probe"],
    ["command -v", "Bash", bash("command -v bun"), "probe"],
    ["Read of a missing file", "Read", { file_path: "/repo/odd/tasks/x.md" }, "probe"],
    ["git apply is a real failure", "Bash", bash("cd '/repo' && git apply --check -"), "error"],
    ["probe followed by a real command", "Bash", bash("rg -q x file && bun test"), "error"],
    ["dev server", "Bash", bash("bunx astro dev --port 4391"), "error"],
    ["MCP tool", "mcp__plugin_engram_engram__mem_save", { title: "x" }, "error"],
    ["REPL", "REPL", {}, "error"],
  ];
  for (const [name, tool, input, kind] of cases) {
    it(name, () => expect(pane.failureKind(tool, input)).toBe(kind));
  }
});

describe("failureKind with the exit code the model read", () => {
  const probe = bash("git merge-base --is-ancestor a origin/main");
  it("exit 1 is the negative answer", () => expect(pane.failureKind("Bash", probe, "Exit code 1")).toBe("probe"));
  it("exit 128 is a real failure, such as an unknown commit", () =>
    expect(pane.failureKind("Bash", probe, "Exit code 128\nfatal: Not a valid commit name a")).toBe("error"));
  it("an unstated exit code falls back to the command", () => expect(pane.failureKind("Bash", probe, "")).toBe("probe"));
});

describe("failureLine", () => {
  it("reads a probe as a dim negative answer, not a failure", () => {
    const line = pane.failureLine("Bash", bash("git cat-file -e origin/main:a.md"));
    expect(line.text).toBe(`${pane.ICONS.question} Bash respondió «no»: git cat-file -e origin/main:a.md`);
    expect(line.style).toEqual({ dimColor: true });
  });

  it("keeps a real failure red", () => {
    const line = pane.failureLine("Bash", bash("git apply --check -"));
    expect(line.text).toBe(`${pane.ICONS.error} Bash falló: git apply --check -`);
    expect(line.style).toEqual({ color: "error" });
  });

  it("drops the empty summary instead of printing {}", () => {
    expect(pane.failureLine("REPL", {}).text).toBe(`${pane.ICONS.error} REPL falló`);
  });
});

describe("summarize", () => {
  it("returns an empty string when the input has no own fields", () => {
    expect(pane.summarize({ tool_use_id: "t1" })).toBe("");
  });
});

describe("tallyCalls and tallyLine", () => {
  it("counts successes, negative answers, failures and interruptions apart", () => {
    const tally = pane.tallyCalls([
      { tool: "Bash", input: bash("git status") },
      { tool: "Edit", input: { file_path: "a.ts" } },
      { tool: "Bash", input: bash("git merge-base --is-ancestor a main"), isErrored: true },
      { tool: "Read", input: { file_path: "missing.md" }, isErrored: true },
      { tool: "Bash", input: bash("git apply x.patch"), isErrored: true },
      { tool: "Bash", input: bash("sleep 9"), isInterrupted: true },
      { tool: "Bash", input: bash("bun test"), isRunning: true },
    ]);
    expect(tally).toEqual({ ok: 2, probes: 2, errors: 1, interrupted: 1 });
    expect(pane.tallyLine(tally)).toBe(
      `${pane.ICONS.ok} 2 herramientas bien · 2 comprobaciones con respuesta «no» · 1 con error · 1 interrumpida`,
    );
  });

  it("shows only the success count when nothing failed", () => {
    expect(pane.tallyLine({ ok: 1, probes: 0, errors: 0, interrupted: 0 })).toBe(`${pane.ICONS.ok} 1 herramienta bien`);
  });
});
