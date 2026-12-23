import { beforeAll, describe, expect, it, mock } from "bun:test";
import { join } from "node:path";

type Where = { project: string; session?: string };
type NotifyItem = { key: string; text: string; what?: string; project?: string; session?: string };
type Notice = { title: string; subtitle?: string; body: string[] };
type TurnEnd = { reason: string; durationMs: number; agentId?: string; answer?: string; refusal?: { category: string | null; explanation: string | null } };
type Entry = { id: string; tool: string; summary: string; status: string; output: string; startedAt: number; command?: string; file?: string };
type Commit = { sha: string; subject: string; branch: string; at: number };

interface NotifyModule {
  MASK: string;
  noticeOf(items: NotifyItem[]): Notice | undefined;
  titleOf(where: Partial<Where>): string;
  drain(state: { pending: NotifyItem[]; seen: string[] }): { queue: { pending: NotifyItem[]; seen: string[] }; notice: Notice | undefined };
  redact(line: string): string;
  requestOf(text: string): string | undefined;
  asksBack(answer: string): boolean;
  turnLine(e: TurnEnd, result?: string[]): string | undefined;
  turnResult(work: { entries: Entry[]; commits: Commit[] }, since: number): string[];
  projectLabel(place: { root: string; repoRoot?: string; top?: string; branch?: string }): string;
  sessionTitleOf(found: string): string | undefined;
  engineText(notice: Notice): string;
  jtermNotifyArgv(session: string, notice: Notice): string[];
  osNotifyArgv(kind: "darwin" | "linux" | "other", notice: Notice): string[] | undefined;
}

const HOOKS = join(import.meta.dir, "../../templates/claude-tui/activity-pane/hooks");

let notify: NotifyModule;
beforeAll(async () => {
  mock.module("claude-code", () => ({ atom: (_ref: unknown, initial: unknown) => ({ initial }), read: async () => undefined, update: async () => undefined }));
  mock.module("react/jsx-dev-runtime", () => ({ jsxDEV: () => null, Fragment: "fragment" }));
  notify = (await import(join(HOOKS, "feat-notify.tsx"))) as NotifyModule;
});

const MIN = 60_000;

describe("projectLabel", () => {
  const cases: [string, { root: string; repoRoot?: string; top?: string; branch?: string }, string][] = [
    ["main checkout", { root: "/r/terminal", repoRoot: "/r/terminal", top: "/r/terminal", branch: "main" }, "terminal"],
    ["main checkout on a feature branch", { root: "/r/terminal", repoRoot: "/r/terminal", top: "/r/terminal", branch: "feat/x" }, "terminal"],
    ["linked worktree on a branch", { root: "/r/pb/.claude/worktrees/notify", repoRoot: "/r/pb", top: "/r/pb/.claude/worktrees/notify", branch: "feat/notify" }, "pb · feat/notify"],
    ["detached worktree falls back to its folder", { root: "/r/pb/.claude/worktrees/notify-context", repoRoot: "/r/pb", top: "/r/pb/.claude/worktrees/notify-context", branch: "HEAD" }, "pb · notify-context"],
    ["subfolder of the main checkout", { root: "/r/pb/src", repoRoot: "/r/pb", top: "/r/pb", branch: "main" }, "pb"],
    ["not a repository", { root: "/Users/me/notes" }, "notes"],
  ];
  for (const [name, place, expected] of cases) it(name, () => expect(notify.projectLabel(place)).toBe(expected));
});

describe("sessionTitleOf", () => {
  const cases: [string, string, string | undefined][] = [
    ["latest custom title wins over AI titles", '"aiTitle":"Error en la terminal"\n"customTitle":"Old"\n"customTitle":"Agents sidebar"\n"aiTitle":"Later AI"', "Agents sidebar"],
    ["AI title when nothing was renamed", '"aiTitle":"First"\n"aiTitle":"Notificaciones claras"', "Notificaciones claras"],
    ["escaped quotes decode", '"customTitle":"Fix \\"quoted\\" bug"', 'Fix "quoted" bug'],
    ["empty titles are skipped", '"customTitle":"Kept"\n"customTitle":""', "Kept"],
    ["no title", "", undefined],
  ];
  for (const [name, found, expected] of cases) it(name, () => expect(notify.sessionTitleOf(found)).toBe(expected));
});

describe("redact", () => {
  const cases: [string, string, string][] = [
    ["Anthropic key", "usa sk-ant-api03-abcdefghijklmnopqrstuv para probar", "usa ••• para probar"],
    ["GitHub token", "export ghp_abcdefghijklmnopqrstuvwxyz0123456789", "export •••"],
    ["AWS key id", "AKIAABCDEFGHIJKLMNOP en el env", "••• en el env"],
    ["bearer header", "curl -H 'Authorization: Bearer abc.def.ghi123'", "curl -H 'Authorization: Bearer •••'"],
    ["URL credentials", "clona https://user:hunter22@github.com/x/y", "clona https://•••@github.com/x/y"],
    ["password assignment", "pon password=hunter22 y token: 9f8e7d6c", "pon password=••• y token: •••"],
    ["env-style names", "DATABASE_PASSWORD=hunter22 AWS_SECRET_ACCESS_KEY=abcd/efgh OPENAI_API_KEY=xyz12345", "DATABASE_PASSWORD=••• AWS_SECRET_ACCESS_KEY=••• OPENAI_API_KEY=•••"],
    ["quoted value with spaces", 'password="a b c" listo', "password=••• listo"],
    ["flag followed by its value", "psql --password hunter22 -h db", "psql --password ••• -h db"],
    ["basic authorization", "curl -H 'Authorization: Basic dXNlcjpwYXNz'", "curl -H 'Authorization: Basic •••'"],
    ["GitLab, npm and Stripe tokens", "glpat-abcdefghijklmnopqrstu npm_abcdefghijklmnopqrstuvwxyz0123456789 sk_live_abcdefghijklmnop", "••• ••• •••"],
    ["plain text stays", "arregla la barra lateral", "arregla la barra lateral"],
  ];
  for (const [name, input, expected] of cases) it(name, () => expect(notify.redact(input)).toBe(expected));
});

describe("requestOf", () => {
  const cases: [string, string, string | undefined][] = [
    ["first line of the prompt, attachments dropped", "[Image #102] cuando termina algo estas notificaciones no me sirven\nmás detalle", "cuando termina algo estas notificaciones no me sirven"],
    ["markdown heading marker dropped", "# Task: turn-finished notifications\n\nRepository: x", "Task: turn-finished notifications"],
    ["task-notification markup skipped", "<task-notification>\n<summary>Build finished</summary>", "Build finished"],
    ["secrets redacted", "prueba con token=abcd1234efgh", "prueba con token=•••"],
    ["empty prompt", "", undefined],
  ];
  for (const [name, text, expected] of cases) it(name, () => expect(notify.requestOf(text)).toBe(expected));

  it("cuts a long request to one short line", () => {
    const shown = notify.requestOf("a".repeat(300))!;
    expect(shown.length).toBe(90);
    expect(shown.endsWith("…")).toBe(true);
  });
});

describe("asksBack", () => {
  const cases: [string, boolean][] = [
    ["Listo.\n\n¿Quieres que haga el commit?", true],
    ["**¿Sigo con la fase 2?**", true],
    ["Hecho. Los tests pasan.", false],
    ["", false],
  ];
  for (const [answer, expected] of cases) it(JSON.stringify(answer), () => expect(notify.asksBack(answer)).toBe(expected));
});

describe("turnLine", () => {
  const long = 6 * MIN + 34_000;
  const cases: [string, TurnEnd, string[], string | undefined][] = [
    ["finished with a result", { reason: "answer", durationMs: long, answer: "Hecho." }, ["3 archivos cambiados", "tests pasaron"], "✓ Terminó · 6m 34s · 3 archivos cambiados · tests pasaron"],
    ["finished asking back", { reason: "answer", durationMs: long, answer: "¿Hago el commit?" }, [], "❓ Espera tu respuesta · 6m 34s"],
    ["failed with the API's words", { reason: "error", durationMs: long, answer: "API Error: 529 Overloaded" }, [], "✗ Falló: API Error: 529 Overloaded · 6m 34s"],
    ["failed with nothing said", { reason: "error", durationMs: long, answer: "" }, [], "✗ Falló: error de la API · 6m 34s"],
    ["refused with a category", { reason: "refusal", durationMs: long, answer: "", refusal: { category: "cyber", explanation: null } }, [], "⊘ El modelo rechazó el turno (cyber) · 6m 34s"],
    ["short turn stays quiet", { reason: "answer", durationMs: MIN, answer: "" }, [], undefined],
    ["interrupted turn stays quiet", { reason: "aborted", durationMs: long, answer: "" }, [], undefined],
    ["subagent turn stays quiet", { reason: "answer", durationMs: long, agentId: "a1", answer: "" }, [], undefined],
  ];
  for (const [name, e, result, expected] of cases) it(name, () => expect(notify.turnLine(e, result)).toBe(expected));
});

describe("turnResult", () => {
  const since = 1_000;
  const entry = (over: Partial<Entry>): Entry => ({ id: String(Math.random()), tool: "Edit", summary: "", status: "ok", output: "", startedAt: 2_000, ...over });
  const commit = (subject: string, at: number): Commit => ({ sha: subject, subject, branch: "main", at });

  it("counts distinct files changed and the last test run", () => {
    const entries = [entry({ file: "a.ts" }), entry({ file: "a.ts" }), entry({ tool: "Write", file: "b.ts" }), entry({ file: "c.ts", status: "error" }), entry({ tool: "Bash", command: "bun test", status: "error" }), entry({ tool: "Bash", command: "bun test x", status: "ok" })];
    expect(notify.turnResult({ entries, commits: [] }, since)).toEqual(["2 archivos cambiados", "tests pasaron"]);
  });

  it("names the last commit instead of the files", () => {
    const commits = [commit("feat(app): first", 1_500), commit("fix(app): second", 1_800), commit("chore: before the turn", 500)];
    expect(notify.turnResult({ entries: [entry({ file: "a.ts" })], commits }, since)).toEqual(["2 commits, el último «fix(app): second»"]);
  });

  it("names a single commit", () => {
    expect(notify.turnResult({ entries: [], commits: [commit("docs: readme", 1_200)] }, since)).toEqual(["commit «docs: readme»"]);
  });

  it("ignores work from before the turn", () => {
    expect(notify.turnResult({ entries: [entry({ file: "a.ts", startedAt: 10 }), entry({ tool: "Bash", command: "bun test", status: "error", startedAt: 10 })], commits: [] }, since)).toEqual([]);
  });
});

describe("noticeOf", () => {
  it("a single finished turn: project and session up top, the request, then the outcome", () => {
    expect(
      notify.noticeOf([{ key: "turn:1", project: "project-brain · notify-context", session: "Notificaciones claras", what: "cuando termina algo estas notificaciones no me sirven", text: "✓ Terminó · 6m 34s · 3 archivos cambiados · tests pasaron" }]),
    ).toEqual({
      title: "project-brain · notify-context — Notificaciones claras",
      subtitle: "cuando termina algo estas notificaciones no me sirven",
      body: ["✓ Terminó · 6m 34s · 3 archivos cambiados · tests pasaron"],
    });
  });

  it("a background task without a request has no subtitle", () => {
    expect(notify.noticeOf([{ key: "task:1", project: "terminal", text: "✗ Comando 'bun test' falló (código 1) · FAIL · 2m 10s" }])).toEqual({
      title: "terminal",
      body: ["✗ Comando 'bun test' falló (código 1) · FAIL · 2m 10s"],
    });
  });

  it("a burst across projects names the project on every line", () => {
    const notice = notify.noticeOf([
      { key: "turn:1", project: "terminal", what: "Arreglar la barra lateral", text: "✓ Terminó · 4m 02s" },
      { key: "ci:9", project: "project-brain", text: "✗ CI test falló · job unit" },
      { key: "turn:2", project: "terminal", what: "Revisar el PR", text: "❓ Espera tu respuesta · 2m 30s" },
    ]);
    expect(notice).toEqual({
      title: "3 terminaron en 2 proyectos",
      body: ["terminal: Arreglar la barra lateral — ✓ Terminó · 4m 02s", "project-brain: ✗ CI test falló · job unit", "terminal: Revisar el PR — ❓ Espera tu respuesta · 2m 30s"],
    });
  });

  it("a burst in one project puts the project in the title and counts the rest", () => {
    const items = ["a", "b", "c", "d", "e"].map((key) => ({ key, project: "terminal", text: `✓ ${key}` }));
    expect(notify.noticeOf(items)).toEqual({ title: "terminal · 5 terminaron", body: ["✓ a", "✓ b", "✓ c", "y 2 más"] });
  });

  it("never falls back to the old fixed title", () => {
    expect(notify.noticeOf([{ key: "k", text: "✓ x" }])?.title).toBe("Claude");
    expect(notify.titleOf({ project: "terminal" })).toBe("terminal");
  });

  it("drain hands the whole burst over once and remembers its keys", () => {
    const drained = notify.drain({ pending: [{ key: "a", project: "p", text: "✓ a" }], seen: ["old"] });
    expect(drained.notice?.title).toBe("p");
    expect(drained.queue).toEqual({ pending: [], seen: ["old", "a"] });
    expect(notify.drain(drained.queue).notice).toBeUndefined();
  });
});

describe("channels", () => {
  const notice: Notice = { title: 'repo "x"', subtitle: "Arreglar \\ algo", body: ["✓ Terminó · 6m 34s", "y 1 más"] };

  it("osascript gets a title, a subtitle and a multi-line body, escaped", () => {
    expect(notify.osNotifyArgv("darwin", notice)).toEqual([
      "/usr/bin/osascript",
      "-e",
      'display notification "✓ Terminó · 6m 34s\\ny 1 más" with title "repo \\"x\\"" subtitle "Arreglar \\\\ algo"',
    ]);
  });

  it("osascript leaves out the subtitle when there is none", () => {
    expect(notify.osNotifyArgv("darwin", { title: "t", body: ["b"] })?.[2]).toBe('display notification "b" with title "t"');
  });

  it("notify-send keeps the title and puts the rest on separate lines", () => {
    expect(notify.osNotifyArgv("linux", notice)).toEqual(["notify-send", "--app-name=Claude", "--", 'repo "x"', "Arreglar \\ algo\n✓ Terminó · 6m 34s\ny 1 más"]);
  });

  it("the engine's channel gets one line", () => {
    expect(notify.engineText(notice)).toBe("Arreglar \\ algo — ✓ Terminó · 6m 34s | y 1 más");
    expect(notify.engineText({ title: "t", body: ["a", "b"] })).toBe("a | b");
  });

  it("jterm gets the session to go back to and one line that cannot be read as a flag", () => {
    expect(notify.jtermNotifyArgv("7", { title: "repo", body: ["--fast terminó"] })).toEqual([
      "jt", "notify", "--session", "7", "--title", "repo", "--", "--fast terminó",
    ]);
  });

  it("other systems have no command", () => {
    expect(notify.osNotifyArgv("other", notice)).toBeUndefined();
  });
});
