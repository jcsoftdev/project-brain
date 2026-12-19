import { basename, dirname, resolve } from "node:path";
import { needsShellExpansion, type ShellCommand } from "./shell-command.js";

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
  | "script"
  | "workspace-script"
  | "turbo";

export interface TestRun {
  runner: Runner;
  kind: TestKind;
  invocation: string;
  directory: string;
  paths: string[];
  everyPackage: boolean;
  script: string | null;
}

interface Options {
  flags: string[];
  positionals: string[];
  values: Map<string, string>;
}

interface RunnerFlags {
  takesValue: ReadonlySet<string>;
  narrows: ReadonlySet<string>;
  narrowsAttached?: RegExp;
}

const flagSet = (names: string): ReadonlySet<string> => new Set(names.split(" "));

const CARGO: RunnerFlags = {
  takesValue: flagSet(
    "--target --target-dir --features -F --jobs -j --profile --color --message-format --config -Z --exclude --manifest-path --lockfile-path --test-threads --retries --build-jobs --cargo-profile -P --failure-output --success-output --status-level --final-status-level --max-fail --tool-config-file --config-file",
  ),
  narrows: flagSet("-p --package --test --bin --example --bench -E --filterset --filter-expr --partition --no-run --help -h --version -V"),
  narrowsAttached: /^-p./,
};
const LIBTEST: RunnerFlags = {
  takesValue: flagSet("--test-threads --skip --format --color -Z --logfile"),
  narrows: flagSet("--list --help -h"),
};
const GRADLE: RunnerFlags = {
  takesValue: flagSet(
    "-x --exclude-task -c -b --build-file --settings-file -I --init-script -g --gradle-user-home --max-workers --console --warning-mode",
  ),
  narrows: flagSet("--tests -p --project-dir --dry-run -m --help -h --stop --version --status"),
};
const XCODE: RunnerFlags = {
  takesValue: flagSet(
    "-scheme -project -workspace -destination -configuration -sdk -derivedDataPath -resultBundlePath -arch -target -jobs -xctestrun -toolchain -enableCodeCoverage -parallel-testing-enabled -parallel-testing-worker-count -maximum-parallel-testing-workers -clonedSourcePackagesDirPath -test-iterations -testLanguage -testRegion -skip-testing",
  ),
  narrows: flagSet("-only-testing -only-test-configuration -testPlan -list -showBuildSettings -help -version"),
};
const SWIFT: RunnerFlags = {
  takesValue: flagSet(
    "-c --configuration --package-path --scratch-path --build-path -j --jobs --num-workers --skip --xunit-output --triple --sdk -Xswiftc -Xcc -Xlinker --traits",
  ),
  narrows: flagSet("--filter --specifier -s --list-tests -l --help -h"),
};
const BUN: RunnerFlags = {
  takesValue: flagSet(
    "--timeout --rerun-each --retry --seed --coverage-reporter --coverage-dir --reporter --reporter-outfile --max-concurrency --path-ignore-patterns --preload -r --env-file --config -c --timings --cwd",
  ),
  narrows: flagSet("-t --test-name-pattern --changed --only --only-failures --shard --files-from --filter -F --help -h"),
};
const JS: RunnerFlags = {
  takesValue: flagSet(
    "--config -c --reporter --reporters --environment --env --pool --coverageDirectory --coverageReporters --maxWorkers --minWorkers --testTimeout --hookTimeout --mode --outputFile --retry --setupFilesAfterEnv --rootDir --maxConcurrency",
  ),
  narrows: flagSet(
    "-t --testNamePattern --test-name-pattern --testPathPattern --testPathPatterns --changed --onlyChanged -o --changedSince --lastCommit --related --findRelatedTests --runTestsByPath --project --selectProjects --shard --dir --root -r --listTests --showConfig --mergeReports --help -h --version -v",
  ),
  narrowsAttached: /^-t./,
};
const PLAYWRIGHT: RunnerFlags = {
  takesValue: flagSet(
    "--config -c --workers -j --reporter --project --retries --timeout --output --trace --max-failures --repeat-each --grep-invert --tsconfig --global-timeout --browser --ui-host --ui-port",
  ),
  narrows: flagSet("-g --grep --only-changed --last-failed --shard --list --help -h"),
  narrowsAttached: /^-g./,
};
const GO: RunnerFlags = {
  takesValue: flagSet(
    "-timeout -count -parallel -tags -coverprofile -covermode -coverpkg -cpu -cpuprofile -memprofile -o -p -mod -modfile -ldflags -gcflags -exec -shuffle -vet -C",
  ),
  narrows: flagSet("-run -bench -fuzz -list -c -h -help"),
};
const PYTEST: RunnerFlags = {
  takesValue: flagSet(
    "-c -n --numprocesses -o -p -W -m --cov-report --cov-config --maxfail --tb --junitxml --junit-xml --rootdir --confcutdir --timeout --durations --ignore --ignore-glob --deselect --log-level --dist --basetemp",
  ),
  narrows: flagSet(
    "-k --lf --last-failed --testmon --picked --sw --stepwise --co --collect-only --pyargs --help -h --version -V --fixtures --markers",
  ),
  narrowsAttached: /^-k./,
};
const SCRIPT: RunnerFlags = {
  takesValue: flagSet("--reporter --loglevel --config"),
  narrows: flagSet(
    "--filter -F --affected -p -w --workspace --prefix -C --dir --cwd -t --testNamePattern --test-name-pattern --testPathPattern --testPathPatterns --changed --onlyChanged -o --changedSince --related --findRelatedTests --runTestsByPath --grep -g --only-changed --project --shard --help -h",
  ),
};
const TURBO: RunnerFlags = {
  takesValue: flagSet("--concurrency --cache-dir --token --team --log-order --output-logs --env-mode"),
  narrows: flagSet("--filter -F --affected --dry --dry-run --graph --cwd --help -h"),
};

const WHOLE_SUITE_SCRIPT = /^test(?::all)?$/;
const GRADLE_SUITE_TASK = /^(?:test|check|allTests|test\w*UnitTest)$/;
const GO_RECURSIVE = /(?:^|\/)\.\.\.$/;

function readOptions(args: string[], { takesValue }: RunnerFlags): Options {
  const options: Options = { flags: [], positionals: [], values: new Map() };
  for (let at = 0; at < args.length; at++) {
    const word = args[at]!;
    if (word === "--") continue;
    if (!word.startsWith("-") || word === "-") {
      options.positionals.push(word);
      continue;
    }
    const [name = word, attached] = word.split(/[=:](.*)/s);
    options.flags.push(name);
    if (attached === undefined && takesValue.has(name)) options.values.set(name, args[++at] ?? "");
    else if (attached !== undefined) options.values.set(name, attached);
  }
  return options;
}

const isNarrowed = ({ flags }: Options, { narrows, narrowsAttached }: RunnerFlags): boolean =>
  flags.some((flag) => narrows.has(flag) || narrowsAttached?.test(flag));

interface Invocation {
  args: string[];
  directory: string;
}

type Reading = Partial<Pick<TestRun, "directory" | "paths" | "everyPackage" | "script">> & Pick<TestRun, "runner" | "kind">;

const wholeUnless = (narrowed: boolean, reading: Reading): Reading | null => (narrowed ? null : reading);

function readCargo({ args, directory }: Invocation): Reading | null {
  const withoutToolchain = args[0]?.startsWith("+") ? args.slice(1) : args;
  const forwardedAt = withoutToolchain.indexOf("--");
  const own = readOptions(forwardedAt === -1 ? withoutToolchain : withoutToolchain.slice(0, forwardedAt), CARGO);
  const forwarded = readOptions(forwardedAt === -1 ? [] : withoutToolchain.slice(forwardedAt + 1), LIBTEST);
  const [subcommand = "", ...rest] = own.positionals;
  const isNextest = subcommand === "nextest" && /^r(?:un)?$/.test(rest[0] ?? "");
  if (!isNextest && !/^t(?:est)?$/.test(subcommand)) return null;
  const testNames = [...(isNextest ? rest.slice(1) : rest), ...forwarded.positionals];
  const manifest = own.values.get("--manifest-path");
  return wholeUnless(testNames.length > 0 || isNarrowed(own, CARGO) || isNarrowed(forwarded, LIBTEST), {
    runner: isNextest ? "nextest" : "cargo",
    kind: "rust",
    directory: manifest === undefined ? directory : dirname(resolve(directory, manifest)),
    everyPackage: own.flags.some((flag) => flag === "--workspace" || flag === "--all"),
  });
}

function readGradle({ args }: Invocation): Reading | null {
  const options = readOptions(args, GRADLE);
  return wholeUnless(isNarrowed(options, GRADLE) || !options.positionals.some((task) => GRADLE_SUITE_TASK.test(task)), {
    runner: "gradle",
    kind: "jvm",
  });
}

function readXcodebuild({ args }: Invocation): Reading | null {
  const options = readOptions(args, XCODE);
  const runsTests = options.positionals.some((action) => /^test(?:-without-building)?$/.test(action));
  return wholeUnless(!runsTests || isNarrowed(options, XCODE), { runner: "xcodebuild", kind: "swift" });
}

function readSwift({ args, directory }: Invocation): Reading | null {
  const options = readOptions(args.slice(1), SWIFT);
  return wholeUnless(args[0] !== "test" || options.positionals.length > 0 || isNarrowed(options, SWIFT), {
    runner: "swift",
    kind: "swift",
    directory: resolve(directory, options.values.get("--package-path") ?? "."),
  });
}

function readScript(options: Options, words: string[]): Reading | null {
  const [script = "", ...paths] = words;
  return wholeUnless(!WHOLE_SUITE_SCRIPT.test(script) || isNarrowed(options, SCRIPT), {
    runner: "script",
    kind: "js",
    paths,
    script,
  });
}

function readPackageManager({ args }: Invocation): Reading | null {
  const options = readOptions(args, SCRIPT);
  const [first = "", ...rest] = options.positionals;
  if (first === "run" || first === "run-script") return readScript(options, rest);
  return readScript(options, [first === "t" || first === "tst" ? "test" : first, ...rest]);
}

function readBun(invocation: Invocation): Reading | null {
  const options = readOptions(invocation.args, BUN);
  const [first, ...paths] = options.positionals;
  if (first === "run") return readPackageManager(invocation);
  return wholeUnless(first !== "test" || isNarrowed(options, BUN), {
    runner: "bun",
    kind: "js",
    paths,
    directory: resolve(invocation.directory, options.values.get("--cwd") ?? "."),
  });
}

function readVitest({ args }: Invocation): Reading | null {
  const options = readOptions(args, JS);
  const [mode = "", ...rest] = options.positionals;
  const isRun = /^(?:run|watch|dev)$/.test(mode);
  const isOtherMode = /^(?:list|bench|related|init|typecheck)$/.test(mode);
  return wholeUnless(isOtherMode || isNarrowed(options, JS), { runner: "vitest", kind: "js", paths: isRun ? rest : options.positionals });
}

function readJest({ args }: Invocation): Reading | null {
  const options = readOptions(args, JS);
  return wholeUnless(isNarrowed(options, JS), { runner: "jest", kind: "js", paths: options.positionals });
}

function readPlaywright({ args }: Invocation): Reading | null {
  const options = readOptions(args, PLAYWRIGHT);
  const [mode, ...paths] = options.positionals;
  return wholeUnless(mode !== "test" || isNarrowed(options, PLAYWRIGHT), { runner: "playwright", kind: "e2e", paths });
}

function readGo({ args, directory }: Invocation): Reading | null {
  const options = readOptions(args.slice(1).map((word) => word.replace(/^--(?=\w)/, "-")), GO);
  const trees = options.positionals.filter((pattern) => GO_RECURSIVE.test(pattern)).map((pattern) => pattern.replace(GO_RECURSIVE, "") || ".");
  return wholeUnless(args[0] !== "test" || trees.length === 0 || isNarrowed(options, GO), {
    runner: "go",
    kind: "go",
    paths: trees,
    directory: resolve(directory, options.values.get("-C") ?? "."),
  });
}

function readPytest({ args }: Invocation): Reading | null {
  const options = readOptions(args, PYTEST);
  return wholeUnless(isNarrowed(options, PYTEST), { runner: "pytest", kind: "python", paths: options.positionals });
}

function readTurbo({ args }: Invocation): Reading | null {
  const options = readOptions(args, TURBO);
  return wholeUnless(!options.positionals.includes("test") || isNarrowed(options, TURBO), { runner: "turbo", kind: "js" });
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
  npm: flagSet("exec x"),
  pnpm: flagSet("exec dlx"),
  yarn: flagSet("exec dlx"),
  bun: flagSet("x"),
  uv: flagSet("run"),
  poetry: flagSet("run"),
  pipenv: flagSet("run"),
};
const BINARY_SHORTHAND = /^(?:vitest|jest|playwright|turbo)$/;

const withoutLeadingFlags = (words: string[]): string[] => {
  const start = words.findIndex((word) => !word.startsWith("-"));
  return start === -1 ? [] : words.slice(start);
};

function launched([program = "", ...args]: string[]): string[] | null {
  const name = basename(program);
  const [first = ""] = args;
  if (PACKAGE_RUNNER.test(name)) return withoutLeadingFlags(args);
  if (PYTHON.test(name)) return first === "-m" ? args.slice(1) : null;
  if (LAUNCHER_SUBCOMMANDS[name]?.has(first)) return withoutLeadingFlags(args.slice(1));
  if ((name === "pnpm" || name === "yarn") && BINARY_SHORTHAND.test(first)) return args;
  return null;
}

function unwrapped(words: string[]): string[] {
  const inner = launched(words);
  return inner === null ? words : unwrapped(inner);
}

export function wholeSuiteCandidates(commands: ShellCommand[]): TestRun[] {
  return commands.flatMap(({ words, directory }): TestRun[] => {
    const [program = "", ...args] = unwrapped(words);
    const name = basename(program);
    const read = Object.hasOwn(READERS, name) ? READERS[name] : undefined;
    if (!read || directory === null || args.some(needsShellExpansion)) return [];
    const text = words.slice(0, words.length - args.length).join(" ");
    const reading = read({ args, directory });
    return reading ? [{ invocation: text, directory, paths: [], everyPackage: false, script: null, ...reading }] : [];
  });
}
