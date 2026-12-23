import { beforeEach, describe, expect, it, mock } from "bun:test";
import { join } from "node:path";

type Notice = { title: string; body: string[] };
interface NotifyModule {
  sendNotification(api: unknown, notice: Notice): Promise<string>;
}

const FEATURE = join(import.meta.dir, "../../templates/claude-tui/activity-pane/hooks/feat-notify.tsx");
const notice: Notice = { title: "repo", body: ["✓ Terminó"] };

let load = 0;
let notify: NotifyModule;
beforeEach(async () => {
  mock.module("claude-code", () => ({ atom: (_ref: unknown, initial: unknown) => ({ initial }), read: async () => undefined, update: async () => undefined }));
  mock.module("react/jsx-dev-runtime", () => ({ jsxDEV: () => null, Fragment: "fragment" }));
  notify = (await import(`${FEATURE}?load=${load++}`)) as NotifyModule;
});

const machine = (vars: Record<string, string>, jtExit: number) => {
  const ran: string[] = [];
  const answers: Record<string, (argv: string[]) => { exitCode: number; stdout: string }> = {
    "/usr/bin/printenv": ([, name = ""]) => ({ exitCode: name in vars ? 0 : 1, stdout: vars[name] ?? "" }),
    jt: () => ({ exitCode: jtExit, stdout: "" }),
    uname: () => ({ exitCode: 0, stdout: "Darwin\n" }),
    "/usr/bin/osascript": () => ({ exitCode: 0, stdout: "" }),
  };
  const run = async (argv: string[]) => {
    const program = argv[0] ?? "";
    if (program !== "/usr/bin/printenv") ran.push(program);
    return answers[program]?.(argv) ?? { exitCode: 127, stdout: "" };
  };
  const api = { ui: { notify: async () => ({ isSent: false, reason: "no-channel" }) }, process: { run } };
  return { api, ran };
};

const JTERM = { TERM_PROGRAM: "jterm", T_SESSION_ID: "7" };

describe("who raises the notification when the engine has no channel", () => {
  const cases: [string, Record<string, string>, number, string, string[]][] = [
    ["jterm, and nothing else runs", JTERM, 0, "jterm", ["jt"]],
    ["the system when jterm refuses", JTERM, 1, "/usr/bin/osascript", ["jt", "uname", "/usr/bin/osascript"]],
    ["the system in a program that jterm started", { ...JTERM, TERM_PROGRAM: "vscode" }, 0, "/usr/bin/osascript", ["uname", "/usr/bin/osascript"]],
    ["the system outside jterm", {}, 0, "/usr/bin/osascript", ["uname", "/usr/bin/osascript"]],
  ];
  for (const [name, vars, jtExit, channel, programs] of cases)
    it(name, async () => {
      const { api, ran } = machine(vars, jtExit);
      expect(await notify.sendNotification(api, notice)).toBe(channel);
      expect(ran).toEqual(programs);
    });
});
