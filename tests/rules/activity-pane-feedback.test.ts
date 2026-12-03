import { beforeAll, describe, expect, it, mock } from "bun:test";
import { join } from "node:path";

type FailureKind = "probe" | "error";
type Entry = { id: string; tool: string; summary: string; status: string; output: string; startedAt: number; command?: string; file?: string };

interface PaneModule {
  ICONS: Record<string, string>;
  summarize(input: Record<string, unknown>): string;
  failureKind(tool: string, input: Record<string, unknown>, output?: unknown): FailureKind;
  failureLine(tool: string, input: Record<string, unknown>): { kind: FailureKind; text: string; style: Record<string, unknown> };
  groupSteps(list: Entry[]): { key: string; items: Entry[] }[];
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
    ["a probe after cd", "Bash", bash("cd /repo && test -f package.json"), "probe"],
    ["test -f", "Bash", bash("test -f package.json"), "probe"],
    ["bracket test", "Bash", bash("[ -d node_modules ]"), "probe"],
    ["command -v", "Bash", bash("command -v bun"), "probe"],
    ["git apply is a real failure", "Bash", bash("cd '/repo' && git apply --check -"), "error"],
    ["probe followed by a real command", "Bash", bash("rg -q x file && bun test"), "error"],
    ["real command short-circuited before a probe", "Bash", bash("bun test && rg -q x f"), "error"],
    ["probe as a fallback", "Bash", bash("bun test || grep -q x f"), "error"],
    ["probe at the end of a pipe", "Bash", bash("set -o pipefail; bun test | rg FAIL"), "error"],
    ["cd that fails before a probe", "Bash", bash("cd /nope && test -f x && echo ok"), "error"],
    ["multi-line script that starts with a probe", "Bash", bash("rg -q foo src\nbun run build"), "error"],
    ["dev server", "Bash", bash("bunx astro dev --port 4391"), "error"],
    ["MCP tool", "mcp__plugin_engram_engram__mem_save", { title: "x" }, "error"],
    ["REPL", "REPL", {}, "error"],
  ];
  for (const [name, tool, input, kind] of cases) {
    it(name, () => expect(pane.failureKind(tool, input)).toBe(kind));
  }

  it("a Read of a missing file is a negative answer", () =>
    expect(pane.failureKind("Read", { file_path: "/repo/x.md" }, "File does not exist.")).toBe("probe"));
  it("any other Read error stays a failure", () =>
    expect(pane.failureKind("Read", { file_path: "/repo" }, "EISDIR: illegal operation on a directory")).toBe("error"));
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

describe("groupSteps", () => {
  it("keeps every call of a step, so the pane can unfold it", () => {
    const entry = (id: string, file: string): Entry => ({ id, tool: "Edit", summary: file, status: "ok", output: "", startedAt: 0, file });
    const [step] = pane.groupSteps([entry("a", "x.ts"), entry("b", "y.ts")]);
    expect(step?.items.map((one) => one.id)).toEqual(["a", "b"]);
  });
});
