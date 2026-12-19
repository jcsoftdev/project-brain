import { readFile, realpath } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { isHeavyBuild } from "./build-turn.js";
import { runGit } from "./commit-check.js";
import { resolveRuns, type ResolvedRun } from "./package-script.js";
import { shellCommands, shellComments } from "./shell-command.js";
import { isWithin, ownerOf, type ProjectProbe } from "./test-project.js";
import { wholeSuiteCandidates, type ScriptRun, type TestRun } from "./test-runners.js";
import { scopedForm, selectionFor, shellQuoted, trackedTests } from "./test-suggestion.js";

export const FULL_SUITE_MARK = "# full-suite";
export const SMALL_SUITE_TEST_FILES = 20;
export const WHOLE_SUITE_SHARE = 0.9;
const MAX_INSPECTED_RUNS = 8;

const MARKED = /(?:^|\s)#\s*full-suite\s*$/;
const MAY_RUN_TESTS = /\b(?:t|tst|tests?|allTests|check|nextest|vitest|jest|pytest|py\.test)\b|UnitTest/;

const coversMost = (reached: string[], all: string[]): string[] => (reached.length >= all.length * WHOLE_SUITE_SHARE ? reached : []);

function reachedTests({ run, packages }: ResolvedRun, root: string, tests: string[]): string[] {
  if (run.kind === "rust" || run.runner === "workspace-script") {
    const standings = new Map(tests.map((file) => [file, ownerOf(join(root, file), packages ?? [])?.standing ?? "outside"]));
    return coversMost(
      tests.filter((file) => standings.get(file) === "covered"),
      tests.filter((file) => standings.get(file) !== "outside"),
    );
  }
  const targets = run.paths.length > 0 ? run.paths.map((path) => resolve(run.directory, path)) : [run.directory];
  return coversMost(tests.filter((file) => targets.some((target) => isWithin(join(root, file), target))), tests);
}

interface Finding {
  invocation: string;
  testFiles: number;
  suggestion: string;
}

function fromDirectory(cwd: string, directory: string): string {
  if (directory === cwd) return "";
  return `cd ${shellQuoted(isWithin(directory, cwd) ? relative(cwd, directory) : directory)} && `;
}

async function inspect(candidate: TestRun | ScriptRun, cwd: string, probe: ProjectProbe): Promise<Finding[]> {
  const [directory, workingDirectory, here] = await Promise.all([candidate.directory, candidate.workingDirectory, cwd].map(probe.realPath));
  const root = (await probe.git(directory!, ["rev-parse", "--show-toplevel"]))?.trim();
  if (!root) return [];
  const resolvedRuns = await resolveRuns({ ...candidate, directory: directory!, workingDirectory: workingDirectory! }, root, probe);
  const findings = resolvedRuns.map(async (resolved): Promise<Finding[]> => {
    const { run } = resolved;
    const tests = await trackedTests(run.kind, root, probe);
    const reached = reachedTests(resolved, root, tests);
    if (reached.length < SMALL_SUITE_TEST_FILES) return [];
    const suggestion = fromDirectory(here!, run.workingDirectory) + scopedForm(run, await selectionFor(resolved, root, tests, probe));
    return [{ invocation: candidate.invocation, testFiles: reached.length, suggestion }];
  });
  return (await Promise.all(findings)).flat();
}

const hasPlaceholder = (suggestion: string): boolean => /<[\w ]+>/.test(suggestion);

function message(findings: Finding[], command: string): string {
  const suites = findings.map(
    ({ invocation, testFiles, suggestion }) =>
      `- This \`${invocation}\` run covers the whole suite (${testFiles} test files). Scoped: \`${suggestion}\`${hasPlaceholder(suggestion) ? " (fill in each <...>)" : ""}`,
  );
  const markPlace = command.includes("<<") ? "on a last line of its own" : "at the very end";
  return [
    "project-brain scoped-tests: run the tests of what changed, not the whole suite.",
    ...suites,
    "If a public API changed, add the packages or tests that depend on it directly.",
    `Only when the user asked for the full suite, or right before a merge: send the same command again with \`${FULL_SUITE_MARK}\` ${markPlace}.`,
    ...(isHeavyBuild(command) ? ["If another hook also asks for a `project-brain build-turn` prefix, make both changes in the same resend."] : []),
  ].join("\n");
}

export const systemProbe: ProjectProbe = {
  git: runGit,
  readText: (path) => readFile(path, "utf8").catch(() => null),
  realPath: realpath,
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export async function scopedTestsOutput(payload: unknown, probe: ProjectProbe = systemProbe): Promise<object | null> {
  if (!isRecord(payload) || payload.tool_name !== "Bash" || !isRecord(payload.tool_input)) return null;
  const { command } = payload.tool_input;
  if (typeof command !== "string" || !MAY_RUN_TESTS.test(command)) return null;
  const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
  const candidates = wholeSuiteCandidates(shellCommands(command, cwd)).slice(0, MAX_INSPECTED_RUNS);
  if (candidates.length === 0 || shellComments(command).some((comment) => MARKED.test(comment))) return null;
  const inspected = await Promise.all(candidates.map((candidate) => inspect(candidate, cwd, probe).catch(() => [])));
  const findings = inspected.flat();
  if (findings.length === 0) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: message(findings, command),
    },
  };
}

export async function execute(): Promise<void> {
  const output = await Bun.stdin
    .text()
    .then((text) => scopedTestsOutput(JSON.parse(text)))
    .catch(() => null);
  if (output !== null) process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exit(0);
}
