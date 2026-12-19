import { basename, dirname, join, relative } from "node:path";
import { isWithin, nearestFile, nulSeparated, ownerOf, type ProjectPackage, type ProjectProbe } from "./test-project.js";
import type { ResolvedRun } from "./package-script.js";
import type { TestKind, TestRun } from "./test-runners.js";

const MAX_SUGGESTED_TARGETS = 8;
const DEFAULT_BRANCHES = ["origin/HEAD", "origin/main", "origin/master", "main", "master"];
const ABBREVIATED_COMMIT_LENGTH = 12;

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
const RUST_SOURCE = /(?:\.rs|(?:^|\/)Cargo\.toml)$/;

const isSourceOf = (kind: TestKind): RegExp => (kind === "rust" ? RUST_SOURCE : TEST_FILES[kind].isSource);

export async function trackedTests(kind: TestKind, root: string, probe: ProjectProbe): Promise<string[]> {
  if (kind === "rust") return nulSeparated(await probe.git(root, ["grep", "-lzE", RUST_TEST_ATTRIBUTE, "--", "*.rs"]));
  const { pathspecs, isTest } = TEST_FILES[kind];
  return nulSeparated(await probe.git(root, ["ls-files", "-z", "--", ...pathspecs])).filter((file) => isTest.test(file));
}

async function forkPoint(root: string, probe: ProjectProbe): Promise<string | null> {
  const found = await Promise.all(DEFAULT_BRANCHES.map((branch) => probe.git(root, ["merge-base", "HEAD", branch])));
  return found.find((commit) => commit !== null)?.trim().slice(0, ABBREVIATED_COMMIT_LENGTH) ?? null;
}

async function changedSince(base: string, root: string, probe: ProjectProbe): Promise<string[]> {
  const [tracked, untracked] = await Promise.all([
    probe.git(root, ["diff", "--name-only", "--diff-filter=d", "-z", base]),
    probe.git(root, ["ls-files", "-z", "--others", "--exclude-standard"]),
  ]);
  return [...new Set([...nulSeparated(tracked), ...nulSeparated(untracked)])].sort();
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

function changedPackages(changed: string[], root: string, packages: ProjectPackage[]): string[] {
  const owners = changed.flatMap((file) => ownerOf(join(root, file), packages) ?? []);
  if (owners.some(({ standing }) => standing === "undeclared")) return [];
  return [...new Set(owners.filter(({ standing }) => standing === "covered").map(({ name }) => name))];
}

async function declaredTestClasses(files: string[], root: string, probe: ProjectProbe): Promise<string[]> {
  const classes = await Promise.all(
    files.map(async (file) => {
      const name = basename(file, ".swift");
      const text = (await probe.readText(join(root, file))) ?? "";
      const declared = [...text.matchAll(/\b(?:class|struct|actor)\s+(\w+)/g)].map(([, type]) => type);
      return declared.includes(name) ? name : null;
    }),
  );
  return classes.includes(null) ? [] : [...new Set(classes.filter((name) => name !== null))];
}

async function changedGoPackages(files: string[], run: TestRun, root: string, probe: ProjectProbe): Promise<string[]> {
  const moduleOf = async (directory: string): Promise<string | undefined> => (await nearestFile(directory, root, ["go.mod"], probe))?.directory;
  const ownModule = await moduleOf(run.directory);
  const directories = [...new Set(files.map((file) => dirname(join(root, file))))];
  const modules = await Promise.all(directories.map(moduleOf));
  return directories.filter((_, at) => modules[at] === ownModule).map((directory) => `./${relative(run.directory, directory)}`);
}

async function changedTargets({ run, packages }: ResolvedRun, changed: string[], root: string, tests: string[], probe: ProjectProbe): Promise<string[]> {
  const inScope = changed.filter((file) => isWithin(join(root, file), run.directory));
  if (run.kind === "rust" || run.runner === "gradle" || run.runner === "workspace-script")
    return changedPackages(changed.filter((file) => isSourceOf(run.kind).test(file)), root, packages ?? []);
  if (run.kind === "go") return changedGoPackages(inScope.filter((file) => TEST_FILES.go.isSource.test(file)), run, root, probe);
  const files = testsOfChange(run.kind, changed, tests).filter((file) => isWithin(join(root, file), run.directory));
  if (run.kind === "swift") return declaredTestClasses(files, root, probe);
  return files.map((file) => relative(run.directory, join(root, file)));
}

const SHELL_SAFE = /^[\w@%=:,./][\w@%=:,./-]*$/;
export const shellQuoted = (text: string): string => (SHELL_SAFE.test(text) ? text : `'${text.replaceAll("'", String.raw`'\\''`)}'`);

export interface Selection {
  targets: string[];
  base: string | null;
  hasModules: boolean;
}

export async function selectionFor(resolved: ResolvedRun, root: string, tests: string[], probe: ProjectProbe): Promise<Selection> {
  const base = await forkPoint(root, probe);
  const changed = base === null ? [] : await changedSince(base, root, probe);
  const targets = await changedTargets(resolved, changed, root, tests, probe);
  const areUsable = targets.length <= MAX_SUGGESTED_TARGETS && targets.every((target) => SHELL_SAFE.test(target));
  const hasModules = (resolved.packages ?? []).filter(({ standing }) => standing !== "outside").length > 1;
  return { base, targets: areUsable ? targets : [], hasModules };
}

const spaced = (parts: string[]): string => parts.filter((part) => part !== "").join(" ");

function workspaceScriptForm({ prefix, invocation: program, tasks: [script] }: TestRun, targets: string[]): string {
  const invocation = spaced([prefix, program]);
  const packages = targets.length > 0 ? targets : ["<package>"];
  const repeated = (flag: string): string => packages.map((name) => `${flag} ${name}`).join(" ");
  switch (basename(program)) {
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

function gradleTargets(tasks: string[], modules: string[], hasModules: boolean): string {
  if (modules.length > 0) return modules.flatMap((module) => tasks.map((task) => `${module}:${task}`)).join(" ");
  const [task, ...others] = tasks;
  const filterable = others.length === 0 && /^test/.test(task ?? "");
  if (!hasModules) return `${filterable ? task : "<test task>"} --tests '<TestClass>'`;
  return tasks.map((name) => `:<module>:${name}`).join(" ") + (filterable ? " --tests '<TestClass>'" : "");
}

const CHANGED_FILES_OPTION: Partial<Record<TestRun["runner"], string>> = {
  bun: "--changed",
  vitest: "--changed",
  jest: "--changedSince",
  playwright: "--only-changed",
};

function targetText({ runner, tasks }: TestRun, { targets, base, hasModules }: Selection): string {
  const orPlaceholder = (placeholder: string): string[] => (targets.length > 0 ? targets : [placeholder]);
  switch (runner) {
    case "cargo":
    case "nextest":
      return orPlaceholder("<crate>").map((name) => `-p ${name}`).join(" ");
    case "gradle":
      return gradleTargets(tasks, targets, hasModules);
    case "xcodebuild":
      return orPlaceholder("<TestClass>").map((name) => `-only-testing:<TestTarget>/${name}`).join(" ");
    case "swift":
      return `--filter '${orPlaceholder("<TestClass>").join("|")}'`;
    case "turbo":
      return base === null ? "--filter=<package>" : `--filter='...[${base}]'`;
    case "go":
      return orPlaceholder("./<package>").join(" ");
    default: {
      const option = base === null ? undefined : CHANGED_FILES_OPTION[runner];
      return orPlaceholder(option ? `${option}=${base}` : "<test file>").join(" ");
    }
  }
}

export function scopedForm(run: TestRun, selection: Selection): string {
  if (run.runner === "workspace-script") return workspaceScriptForm(run, selection.targets);
  return spaced([run.prefix, run.invocation, ...run.beforeTargets, targetText(run, selection), ...run.afterTargets]);
}
