import { basename, dirname, resolve } from "node:path";
import type { ShellCommand } from "./shell-command.js";
import type { ShellWord } from "./shell-lexer.js";
import {
  allFlags,
  BUN,
  CARGO,
  flagValue,
  GO,
  GRADLE,
  JEST,
  LIBTEST,
  nameSet,
  NEXTEST,
  PLAYWRIGHT,
  PYTEST,
  readOptions,
  sourcesOf,
  SWIFT,
  TURBO,
  VITEST,
  XCODE,
  type Flag,
} from "./test-options.js";

export type TestKind = "rust" | "jvm" | "swift" | "js" | "e2e" | "go" | "python";

export type Runner =
  | "cargo"
  | "nextest"
  | "gradle"
  | "xcodebuild"
  | "swift"
  | "bun"
  | "vitest"
  | "jest"
  | "playwright"
  | "go"
  | "pytest"
  | "workspace-script"
  | "turbo";

interface Started {
  prefix: string;
  invocation: string;
  workingDirectory: string;
  directory: string;
  paths: string[];
}

export interface TestRun extends Started {
  runner: Runner;
  kind: TestKind;
  beforeTargets: string[];
  afterTargets: string[];
  everyPackage: boolean;
  excludedPackages: string[];
  tasks: string[];
}

export interface ScriptRun extends Started {
  runner: "script";
  manager: string;
  script: string;
  forwarded: ShellWord[];
  everyMember: boolean;
}

interface Invocation {
  program: string;
  args: ShellWord[];
  directory: string;
}

type TestReading = Pick<TestRun, "runner" | "kind"> & Partial<Omit<TestRun, "prefix" | "invocation" | "workingDirectory">>;
type ScriptReading = Omit<ScriptRun, "prefix" | "invocation" | "workingDirectory" | "directory" | "paths">;
type Reading = TestReading | ScriptReading;

const WHOLE_SUITE_SCRIPT = /^test(?::all)?$/;
const GRADLE_SUITE_TASK = /^(?:test|check|allTests|test\w*UnitTest)$/;
const GO_RECURSIVE = /(?:^|\/)\.\.\.$/;
const WORKSPACE_WIDE_FLAGS = nameSet("--workspace --all --exclude");

const valuesOf = (words: ShellWord[]): string[] => words.map(({ value }) => value);

function splitAtDoubleDash(words: ShellWord[]): [own: ShellWord[], forwarded: ShellWord[]] {
  const at = words.findIndex(({ value }) => value === "--");
  return at === -1 ? [words, []] : [words.slice(0, at), words.slice(at + 1)];
}

function readCargo({ args, directory }: Invocation): Reading | null {
  const toolchain = args[0]?.value.startsWith("+") ? args.slice(0, 1) : [];
  const [own, forwarded] = splitAtDoubleDash(args.slice(toolchain.length));
  const isNextest = own.some(({ value }) => value === "nextest");
  const options = readOptions(own, isNextest ? NEXTEST : CARGO);
  const harness = readOptions(forwarded, LIBTEST);
  if (options === null || harness === null || harness.positionals.length > 0) return null;
  if (!/^(?:t|test|nextest (?:r|run))$/.test(valuesOf(options.positionals).join(" "))) return null;
  const manifest = flagValue(options, "--manifest-path");
  const flags = allFlags(options);
  const scoped = (from: Flag[]): string[] => sourcesOf(from.filter(({ name }) => !WORKSPACE_WIDE_FLAGS.has(name)));
  return {
    runner: isNextest ? "nextest" : "cargo",
    kind: "rust",
    directory: manifest === undefined ? directory : dirname(resolve(directory, manifest)),
    everyPackage: flags.some(({ name }) => name === "--workspace" || name === "--all"),
    excludedPackages: flags.flatMap(({ name, value }) => (name === "--exclude" && value !== null ? [value] : [])),
    beforeTargets: [...sourcesOf(toolchain), ...scoped(options.leading), ...sourcesOf(options.positionals)],
    afterTargets: [...scoped(options.trailing), ...(forwarded.length > 0 ? ["--", ...sourcesOf(forwarded)] : [])],
  };
}

function readGradle({ args }: Invocation): Reading | null {
  const options = readOptions(args, GRADLE);
  if (options === null) return null;
  const flags = allFlags(options);
  const tasks = valuesOf(options.positionals).filter((task) => GRADLE_SUITE_TASK.test(task));
  const excludesTests = flags.some(({ name, value }) => /^(?:-x|--exclude-task)$/.test(name) && /test|check/i.test(value ?? ""));
  return tasks.length === 0 || excludesTests ? null : { runner: "gradle", kind: "jvm", tasks, afterTargets: sourcesOf(flags) };
}

function readXcodebuild({ args }: Invocation): Reading | null {
  const options = readOptions(args, XCODE);
  const runsTests = options?.positionals.some(({ value }) => /^test(?:-without-building)?$/.test(value));
  return runsTests ? { runner: "xcodebuild", kind: "swift", beforeTargets: sourcesOf(args) } : null;
}

function readSwift({ args, directory }: Invocation): Reading | null {
  const options = readOptions(args, SWIFT);
  if (options === null || valuesOf(options.positionals).join(" ") !== "test") return null;
  return {
    runner: "swift",
    kind: "swift",
    directory: resolve(directory, flagValue(options, "--package-path") ?? "."),
    beforeTargets: ["test"],
    afterTargets: sourcesOf(allFlags(options)),
  };
}

const PACKAGE_SCRIPT_VERBS = nameSet("run run-script");
const COSMETIC_SCRIPT_FLAGS = nameSet("--silent -s --if-present --ignore-scripts");
const EVERY_MEMBER_FLAGS = nameSet("-r --recursive --workspaces -ws");
const TEST_SHORTHAND = /^(?:t|tst)$/;

function readPackageManager({ program, args }: Invocation): Reading | null {
  const at = args.findIndex(({ value }) => !value.startsWith("-") && !PACKAGE_SCRIPT_VERBS.has(value));
  if (at === -1) return null;
  const [inner, afterDash] = splitAtDoubleDash(args.slice(at + 1));
  const isNpm = program === "npm";
  const ownWords = [...args.slice(0, at), ...(isNpm ? inner.filter(({ value }) => value.startsWith("-")) : [])];
  const ownFlags = valuesOf(ownWords).filter((word) => !PACKAGE_SCRIPT_VERBS.has(word));
  const everyMember = ownFlags.some((flag) => EVERY_MEMBER_FLAGS.has(flag));
  const isUnderstood = ownFlags.every((flag) => EVERY_MEMBER_FLAGS.has(flag) || COSMETIC_SCRIPT_FLAGS.has(flag));
  const named = args[at]!.value;
  const hasVerb = args.slice(0, at).some(({ value }) => PACKAGE_SCRIPT_VERBS.has(value));
  const script = !hasVerb && TEST_SHORTHAND.test(named) ? "test" : named;
  const forwarded = [...(isNpm ? inner.filter(({ value }) => !value.startsWith("-")) : inner), ...afterDash];
  if (!isUnderstood || !WHOLE_SUITE_SCRIPT.test(script) || (everyMember && forwarded.length > 0)) return null;
  return { runner: "script", manager: program, script, forwarded, everyMember };
}

function readBun(invocation: Invocation): Reading | null {
  if (invocation.args.find(({ value }) => !value.startsWith("-"))?.value === "run") return readPackageManager(invocation);
  const options = readOptions(invocation.args, BUN);
  const [command, ...paths] = options?.positionals ?? [];
  if (options === null || command?.value !== "test") return null;
  return {
    runner: "bun",
    kind: "js",
    paths: valuesOf(paths),
    directory: resolve(invocation.directory, flagValue(options, "--cwd") ?? "."),
    beforeTargets: [...sourcesOf(options.leading), "test"],
    afterTargets: sourcesOf(options.trailing),
  };
}

function readVitest({ args }: Invocation): Reading | null {
  const options = readOptions(args, VITEST);
  if (options === null) return null;
  const words = valuesOf(options.positionals);
  if (/^(?:watch|dev|list|bench|related|init|typecheck|complete)$/.test(words[0] ?? "")) return null;
  return {
    runner: "vitest",
    kind: "js",
    paths: words[0] === "run" ? words.slice(1) : words,
    beforeTargets: ["run"],
    afterTargets: sourcesOf(allFlags(options)),
  };
}

function readJest({ args }: Invocation): Reading | null {
  const options = readOptions(args, JEST);
  return options && { runner: "jest", kind: "js", paths: valuesOf(options.positionals), afterTargets: sourcesOf(allFlags(options)) };
}

function readPlaywright({ args }: Invocation): Reading | null {
  const options = readOptions(args, PLAYWRIGHT);
  const [command, ...paths] = options?.positionals ?? [];
  if (options === null || command?.value !== "test") return null;
  return { runner: "playwright", kind: "e2e", paths: valuesOf(paths), beforeTargets: ["test"], afterTargets: sourcesOf(allFlags(options)) };
}

function readGo({ args, directory }: Invocation): Reading | null {
  const options = readOptions(
    args.map((word) => ({ ...word, value: word.value.replace(/^--(?=\w)/, "-") })),
    GO,
  );
  const [command, ...patterns] = valuesOf(options?.positionals ?? []);
  const trees = patterns.filter((pattern) => GO_RECURSIVE.test(pattern)).map((pattern) => pattern.replace(GO_RECURSIVE, "") || ".");
  if (options === null || command !== "test" || trees.length === 0) return null;
  return {
    runner: "go",
    kind: "go",
    paths: trees,
    directory: resolve(directory, flagValue(options, "-C") ?? "."),
    beforeTargets: ["test", ...sourcesOf(allFlags(options))],
  };
}

function readPytest({ args }: Invocation): Reading | null {
  const options = readOptions(args, PYTEST);
  return options && { runner: "pytest", kind: "python", paths: valuesOf(options.positionals), afterTargets: sourcesOf(allFlags(options)) };
}

function readTurbo({ args }: Invocation): Reading | null {
  const options = readOptions(args, TURBO);
  if (options === null) return null;
  const [first, ...rest] = valuesOf(options.positionals);
  const tasks = first === "run" ? rest : valuesOf(options.positionals);
  return tasks.includes("test") ? { runner: "turbo", kind: "js", tasks, beforeTargets: ["run", ...tasks], afterTargets: sourcesOf(allFlags(options)) } : null;
}

const READERS: Record<string, (invocation: Invocation) => Reading | null> = {
  cargo: readCargo,
  gradle: readGradle,
  gradlew: readGradle,
  xcodebuild: readXcodebuild,
  swift: readSwift,
  bun: readBun,
  vitest: readVitest,
  jest: readJest,
  playwright: readPlaywright,
  go: readGo,
  pytest: readPytest,
  "py.test": readPytest,
  npm: readPackageManager,
  pnpm: readPackageManager,
  yarn: readPackageManager,
  turbo: readTurbo,
};

const PACKAGE_RUNNER = /^(?:npx|bunx|pnpx)$/;
const PYTHON = /^python[\d.]*$/;
const LAUNCHER_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  npm: nameSet("exec x"),
  pnpm: nameSet("exec dlx"),
  yarn: nameSet("exec dlx"),
  bun: nameSet("x"),
  uv: nameSet("run"),
  poetry: nameSet("run"),
  pipenv: nameSet("run"),
};
export const PACKAGE_BINARY = /^(?:vitest|jest|playwright|turbo)$/;

function launcherLength(words: ShellWord[]): number {
  const name = basename(words[0]?.value ?? "");
  const first = words[1]?.value ?? "";
  const skippingFlags = (from: number): number => {
    const length = words.slice(from).findIndex(({ value }) => !value.startsWith("-"));
    return length === -1 ? words.length : from + length;
  };
  if (PACKAGE_RUNNER.test(name)) return skippingFlags(1);
  if (PYTHON.test(name)) return first === "-m" ? 2 : 0;
  if (name === "yarn" && first === "run") return PACKAGE_BINARY.test(words[2]?.value ?? "") ? 2 : 0;
  if (LAUNCHER_SUBCOMMANDS[name]?.has(first)) return skippingFlags(2);
  return (name === "pnpm" || name === "yarn") && PACKAGE_BINARY.test(first) ? 1 : 0;
}

function programIndex(words: ShellWord[]): number {
  const length = launcherLength(words);
  return length === 0 ? 0 : length + programIndex(words.slice(length));
}

export function wholeSuiteCandidates(commands: ShellCommand[]): (TestRun | ScriptRun)[] {
  return commands.flatMap(({ prefix, words, directory }): (TestRun | ScriptRun)[] => {
    if (directory === null || words.some(({ expands }) => expands)) return [];
    const at = programIndex(words);
    const program = basename(words[at]?.value ?? "");
    const reading = Object.hasOwn(READERS, program) ? READERS[program]!({ program, args: words.slice(at + 1), directory }) : null;
    if (reading === null) return [];
    const started: Started = {
      prefix: sourcesOf(prefix).join(" "),
      invocation: sourcesOf(words.slice(0, at + 1)).join(" "),
      workingDirectory: directory,
      directory,
      paths: [],
    };
    if (reading.runner === "script") return [{ ...started, ...reading }];
    return [{ ...started, beforeTargets: [], afterTargets: [], everyPackage: false, excludedPackages: [], tasks: [], ...reading }];
  });
}
