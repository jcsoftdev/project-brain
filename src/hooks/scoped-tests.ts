import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isHeavyBuild } from "./build-turn.js";
import { runGit } from "./commit-check.js";
import { shellCommands, withQuotedTextMasked } from "./shell-command.js";
import { wholeSuiteCandidates, type TestKind, type TestRun } from "./test-runners.js";

export const FULL_SUITE_MARK = "# full-suite";
export const SMALL_SUITE_TEST_FILES = 20;
export const WHOLE_SUITE_SHARE = 0.9;
const MAX_SUGGESTED_TARGETS = 8;

const MARKED = /(?:^|\s)#\s*full-suite\s*$/m;
const MAY_RUN_TESTS = /\b(?:t|tst|tests?|allTests|check|nextest|vitest|jest|pytest|py\.test)\b|UnitTest/;

export interface ProjectProbe {
  git(directory: string, args: string[]): Promise<string | null>;
  readText(path: string): Promise<string | null>;
  realPath(path: string): Promise<string>;
}

interface TestFiles {
  pathspecs: string[];
  isTest: RegExp;
  isSource: RegExp;
}

const JS_TEST = /(?:[._](?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)__tests__\/.*\.[cm]?[jt]sx?)$/;
const JS_TEST_PATHSPECS = ["*.test.*", "*.spec.*", "*_test.*", "*_spec.*", "*__tests__/*"];

const TEST_FILES: Record<Exclude<TestKind, "rust">, TestFiles> = {
  js: { pathspecs: JS_TEST_PATHSPECS, isTest: JS_TEST, isSource: /\.[cm]?[jt]sx?$/ },
  e2e: {
    pathspecs: JS_TEST_PATHSPECS,
    isTest: /(?:\.spec\.[cm]?[jt]sx?|(?:^|\/)(?:e2e|playwright)\/.*[._]test\.[cm]?[jt]sx?)$/,
    isSource: /\.[cm]?[jt]sx?$/,
  },
  jvm: {
    pathspecs: ["*Test.*", "*Tests.*", "*Spec.*"],
    isTest: /(?:Tests?|Spec)\.(?:kt|java|groovy|scala)$/,
    isSource: /\.(?:kt|java|groovy|scala)$/,
  },
  swift: { pathspecs: ["*Test.swift", "*Tests.swift"], isTest: /Tests?\.swift$/, isSource: /\.swift$/ },
  go: { pathspecs: ["*_test.go"], isTest: /_test\.go$/, isSource: /\.go$/ },
  python: { pathspecs: ["*test_*.py", "*_test.py"], isTest: /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/, isSource: /\.py$/ },
};
const RUST_TEST_ATTRIBUTE = "#\\[([a-z_:]+::)?test";

const nulSeparated = (output: string | null): string[] => (output ?? "").split("\0").filter((line) => line !== "");

async function trackedTests(kind: TestKind, root: string, probe: ProjectProbe): Promise<string[]> {
  if (kind === "rust") return nulSeparated(await probe.git(root, ["grep", "-lzE", RUST_TEST_ATTRIBUTE, "--", "*.rs"]));
  const { pathspecs, isTest } = TEST_FILES[kind];
  return nulSeparated(await probe.git(root, ["ls-files", "-z", "--", ...pathspecs])).filter((file) => isTest.test(file));
}

const isWithin = (file: string, directory: string): boolean => file === directory || file.startsWith(directory.endsWith(sep) ? directory : directory + sep);

function directoriesUp(from: string, root: string): string[] {
  const parent = dirname(from);
  return from === root || parent === from ? [from] : [from, ...directoriesUp(parent, root)];
}

async function nearestFile(from: string, root: string, names: string[], probe: ProjectProbe): Promise<{ directory: string; text: string } | null> {
  for (const directory of directoriesUp(from, root)) {
    for (const name of names) {
      const text = await probe.readText(join(directory, name));
      if (text !== null) return { directory, text };
    }
  }
  return null;
}

const isCargoWorkspace = (manifest: string): boolean => /^\s*\[workspace(?:\.[\w.-]+)?\]/m.test(manifest);

async function cargoReach(run: TestRun, root: string, tests: string[], probe: ProjectProbe): Promise<string[]> {
  if (run.everyPackage) return tests;
  const manifest = await nearestFile(run.directory, root, ["Cargo.toml"], probe);
  return manifest && isCargoWorkspace(manifest.text) ? tests.filter((file) => isWithin(join(root, file), manifest.directory)) : [];
}

async function definesScript(run: TestRun, root: string, probe: ProjectProbe): Promise<boolean> {
  const manifest = await nearestFile(run.directory, root, ["package.json"], probe);
  if (manifest === null) return false;
  const { scripts } = JSON.parse(manifest.text) as { scripts?: Record<string, unknown> };
  return typeof scripts?.[run.script ?? ""] === "string";
}

async function isJsWorkspace(directory: string, manifest: string, probe: ProjectProbe): Promise<boolean> {
  const { workspaces } = JSON.parse(manifest) as { workspaces?: unknown };
  return workspaces !== undefined || (await probe.readText(join(directory, "pnpm-workspace.yaml"))) !== null;
}

async function asWorkspaceScript(run: TestRun, root: string, probe: ProjectProbe): Promise<TestRun> {
  if (run.runner !== "script") return run;
  const manifest = await nearestFile(run.directory, root, ["package.json"], probe);
  const delegates = manifest !== null && (await isJsWorkspace(manifest.directory, manifest.text, probe));
  return delegates ? { ...run, runner: "workspace-script" } : run;
}

async function reachedTests(run: TestRun, root: string, tests: string[], probe: ProjectProbe): Promise<string[]> {
  if (run.kind === "rust") return cargoReach(run, root, tests, probe);
  if (run.script !== null && !(await definesScript(run, root, probe))) return [];
  const targets = run.paths.length > 0 ? run.paths.map((path) => resolve(run.directory, path)) : [run.directory];
  const reached = tests.filter((file) => targets.some((target) => isWithin(join(root, file), target)));
  return reached.length >= tests.length * WHOLE_SUITE_SHARE ? reached : [];
}

async function changedFiles(root: string, probe: ProjectProbe): Promise<string[]> {
  const [sinceMain, uncommitted, untracked] = await Promise.all([
    probe.git(root, ["diff", "--name-only", "--diff-filter=d", "-z", "--merge-base", "origin/HEAD"]),
    probe.git(root, ["diff", "--name-only", "--diff-filter=d", "-z", "HEAD"]),
    probe.git(root, ["ls-files", "-z", "--others", "--exclude-standard"]),
  ]);
  return [...new Set([...nulSeparated(sinceMain ?? uncommitted), ...nulSeparated(untracked)])].sort();
}

const subjectOf = (file: string): string =>
  basename(file)
    .replace(/(?:[._](?:test|spec))?\.\w+$/, "")
    .replace(/^test_/, "")
    .replace(/(?<=\w)(?:Tests?|Spec)$/, "");

function testsOfChange(kind: Exclude<TestKind, "rust">, changed: string[], tests: string[]): string[] {
  const { isTest, isSource } = TEST_FILES[kind];
  const subjects = new Set(changed.filter((file) => isSource.test(file)).map(subjectOf));
  return [...new Set([...changed.filter((file) => isTest.test(file)), ...tests.filter((file) => subjects.has(subjectOf(file)))])];
}

async function owners(changed: string[], root: string, names: string[], probe: ProjectProbe): Promise<{ directory: string; text: string }[]> {
  const found = await Promise.all([...new Set(changed.map(dirname))].map((dir) => nearestFile(join(root, dir), root, names, probe)));
  return [...new Map(found.filter((owner) => owner !== null).map((owner) => [owner.directory, owner])).values()];
}

const cratePackage = (manifest: string): string | null =>
  /^\s*\[package\][^[]*?^\s*name\s*=\s*["']([^"']+)["']/ms.exec(manifest)?.[1] ?? null;

function packageWithScript(manifest: string, script: string | null): string | null {
  const { name, scripts } = JSON.parse(manifest) as { name?: unknown; scripts?: Record<string, unknown> };
  return typeof name === "string" && typeof scripts?.[script ?? ""] === "string" ? name : null;
}

function workspaceScriptForm(invocation: string, script: string | null, targets: string[]): string {
  const packages = targets.length > 0 ? targets : ["<package>"];
  const repeated = (flag: string): string => packages.map((name) => `${flag} ${name}`).join(" ");
  switch (basename(invocation)) {
    case "npm":
      return `${invocation} run ${script} ${repeated("-w")}`;
    case "yarn":
      return packages.map((name) => `${invocation} workspace ${name} run ${script}`).join(" && ");
    case "bun":
      return `${invocation} run ${repeated("--filter")} ${script}`;
    default:
      return `${invocation} ${repeated("--filter")} run ${script}`;
  }
}

async function suggestionTargets(run: TestRun, root: string, tests: string[], probe: ProjectProbe): Promise<string[]> {
  const changed = await changedFiles(root, probe);
  const fromDirectory = (file: string): string => relative(run.directory, join(root, file));
  if (run.kind === "rust") {
    const manifests = await owners(changed.filter((file) => /(?:\.rs|Cargo\.toml)$/.test(file)), root, ["Cargo.toml"], probe);
    return manifests.flatMap(({ text }) => cratePackage(text) ?? []);
  }
  if (run.runner === "gradle") {
    const modules = await owners(changed.filter((file) => TEST_FILES.jvm.isSource.test(file)), root, ["build.gradle.kts", "build.gradle"], probe);
    return modules.map(({ directory }) => relative(run.directory, directory)).filter((path) => path !== "" && !path.startsWith(".."));
  }
  if (run.runner === "workspace-script") {
    const manifests = await owners(changed.filter((file) => TEST_FILES.js.isSource.test(file)), root, ["package.json"], probe);
    return manifests.filter(({ directory }) => directory !== run.directory).flatMap(({ text }) => packageWithScript(text, run.script) ?? []);
  }
  const files = testsOfChange(run.kind, changed, tests);
  if (run.kind === "swift") return [...new Set(files.map((file) => basename(file, ".swift")))];
  if (run.kind === "go") return [...new Set(changed.filter((file) => /\.go$/.test(file)).map((file) => "./" + dirname(fromDirectory(file))))];
  return files.map(fromDirectory);
}

const SHELL_SAFE = /^[\w@%+=:,./][\w@%+=:,./-]*$/;

export function scopedForm({ runner, invocation, script }: TestRun, targets: string[]): string {
  const named = (placeholder: string): string => (targets.length > 0 ? targets.join(" ") : placeholder);
  const packages = targets.length > 0 ? targets.map((name) => `-p ${name}`).join(" ") : "-p <crate>";
  switch (runner) {
    case "cargo":
      return `${invocation} test ${packages}`;
    case "nextest":
      return `${invocation} nextest run ${packages}`;
    case "gradle":
      return `${invocation} ${targets.length > 0 ? targets.map((path) => `:${path.replaceAll("/", ":")}:test`).join(" ") : ":<module>:test --tests '<TestClass>'"}`;
    case "xcodebuild":
      return `${invocation} test <same options> ${(targets.length > 0 ? targets : ["<TestClass>"]).map((name) => `-only-testing:<TestTarget>/${name}`).join(" ")}`;
    case "swift":
      return `${invocation} test --filter '${targets.join("|") || "<TestClass>"}'`;
    case "bun":
      return `${invocation} test ${named("--changed")}`;
    case "vitest":
      return `${invocation} run ${named("--changed")}`;
    case "jest":
      return `${invocation} ${named("--onlyChanged")}`;
    case "playwright":
      return `${invocation} test ${named("--only-changed")}`;
    case "go":
      return `${invocation} test ${named("./<package>")}`;
    case "pytest":
      return `${invocation} ${named("<test file>")}`;
    case "script":
      return `${invocation} run ${script} ${basename(invocation) === "npm" ? "-- " : ""}${named("<test file>")}`;
    case "workspace-script":
      return workspaceScriptForm(invocation, script, targets);
    case "turbo":
      return `${invocation} run test --affected`;
  }
}

interface Finding {
  run: TestRun;
  testFiles: number;
  targets: string[];
}

async function inspect(candidate: TestRun, probe: ProjectProbe): Promise<Finding | null> {
  const directory = await probe.realPath(candidate.directory);
  const root = (await probe.git(directory, ["rev-parse", "--show-toplevel"]))?.trim();
  if (!root) return null;
  const run = await asWorkspaceScript({ ...candidate, directory }, root, probe);
  const tests = await trackedTests(run.kind, root, probe);
  const reached = tests.length < SMALL_SUITE_TEST_FILES ? [] : await reachedTests(run, root, tests, probe);
  if (reached.length < SMALL_SUITE_TEST_FILES) return null;
  const targets = await suggestionTargets(run, root, tests, probe);
  const usable = targets.length <= MAX_SUGGESTED_TARGETS && targets.every((target) => SHELL_SAFE.test(target));
  return { run, testFiles: reached.length, targets: usable ? targets : [] };
}

function message(findings: Finding[], command: string): string {
  const suites = findings.map(
    ({ run, testFiles, targets }) =>
      `- This \`${run.invocation}\` run covers the whole suite (${testFiles} test files). Scoped: \`${scopedForm(run, targets)}\``,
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
  if (typeof command !== "string" || !MAY_RUN_TESTS.test(command) || MARKED.test(withQuotedTextMasked(command))) return null;
  const candidates = wholeSuiteCandidates(shellCommands(command, typeof payload.cwd === "string" ? payload.cwd : process.cwd()));
  const inspected = await Promise.all(candidates.map((candidate) => inspect(candidate, probe).catch(() => null)));
  const findings = inspected.filter((finding) => finding !== null);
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
