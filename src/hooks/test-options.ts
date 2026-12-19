import type { ShellWord } from "./shell-lexer.js";

export interface KnownFlags {
  values: ReadonlySet<string>;
  switches: ReadonlySet<string>;
}

export interface Flag {
  name: string;
  value: string | null;
  source: string;
}

export interface Options {
  leading: Flag[];
  trailing: Flag[];
  positionals: ShellWord[];
}

export const nameSet = (names: string): ReadonlySet<string> => new Set(names.split(" "));

const knownFlags = (values: string, switches: string): KnownFlags => ({ values: nameSet(values), switches: nameSet(switches) });

const CARGO_VALUES = "--target --target-dir --features -F --jobs -j --color --message-format --config -Z --exclude --manifest-path --lockfile-path";
const CARGO_SWITCHES =
  "--workspace --all --release -r --all-features --no-default-features --locked --offline --frozen --verbose -v --quiet -q --no-fail-fast --future-incompat-report --ignore-rust-version --all-targets --tests";

export const CARGO = knownFlags(`${CARGO_VALUES} --profile`, `${CARGO_SWITCHES} --timings`);
export const NEXTEST = knownFlags(
  `${CARGO_VALUES} --cargo-profile --build-jobs --test-threads --retries --failure-output --success-output --status-level --final-status-level --max-fail`,
  `${CARGO_SWITCHES} --no-capture --nocapture --hide-progress-bar`,
);
export const LIBTEST = knownFlags("--test-threads --skip --format --color -Z --logfile", "--nocapture --no-capture --show-output --include-ignored -q --quiet");
export const GRADLE = knownFlags(
  "-x --exclude-task -g --gradle-user-home --max-workers --console --warning-mode",
  "--info -i --debug -d --quiet -q --warn -w --stacktrace -s --full-stacktrace -S --continue --parallel --no-parallel --build-cache --no-build-cache --configuration-cache --no-configuration-cache --daemon --no-daemon --offline --rerun-tasks --refresh-dependencies --scan --no-scan --profile",
);
export const XCODE = knownFlags(
  "-scheme -project -workspace -destination -configuration -sdk -derivedDataPath -resultBundlePath -arch -jobs -toolchain -enableCodeCoverage -parallel-testing-enabled -parallel-testing-worker-count -maximum-parallel-testing-workers -clonedSourcePackagesDirPath -testLanguage -testRegion",
  "-quiet -verbose -allowProvisioningUpdates -skipPackagePluginValidation -skipMacroValidation -disableAutomaticPackageResolution -onlyUsePackageVersionsFromResolvedFile -showBuildTimingSummary",
);
export const SWIFT = knownFlags(
  "-c --configuration --package-path --scratch-path --build-path -j --jobs --num-workers --xunit-output --triple --sdk -Xswiftc -Xcc -Xlinker --traits",
  "--parallel --no-parallel --enable-code-coverage --verbose -v --quiet -q",
);
export const BUN = knownFlags(
  "--timeout --rerun-each --retry --seed --coverage-reporter --coverage-dir --reporter --reporter-outfile --reporter-junit-suites --max-concurrency --preload -r --env-file --timings --parallel-delay --environment --globals --cwd",
  "--update-snapshots -u --todo --pass-with-no-tests --concurrent --randomize --coverage --bail --dots --isolate --no-isolate --parallel --update-timings --no-orphans --silent --smol --bun -b",
);
export const VITEST = knownFlags(
  "--reporter --pool --maxWorkers --minWorkers --testTimeout --hookTimeout --teardownTimeout --retry --bail --maxConcurrency --outputFile --environment",
  "--run --coverage --silent --no-color --passWithNoTests --globals --isolate --no-isolate --allowOnly --fileParallelism --no-file-parallelism --update -u --hideSkippedTests --logHeapUsage --no-watch",
);
export const JEST = knownFlags(
  "--reporters --env --maxWorkers -w --coverageDirectory --coverageReporters --testTimeout --maxConcurrency --outputFile",
  "--ci --runInBand -i --coverage --collectCoverage --no-coverage --silent --verbose --bail -b --no-cache --passWithNoTests --forceExit --detectOpenHandles --updateSnapshot -u --colors --json --logHeapUsage --expand -e",
);
export const PLAYWRIGHT = knownFlags(
  "--workers -j --reporter --retries --timeout --output --trace --max-failures --repeat-each --global-timeout --browser",
  "--headed --quiet -x --fully-parallel --forbid-only --pass-with-no-tests --ignore-snapshots --update-snapshots -u",
);
export const GO = knownFlags(
  "-timeout -count -parallel -tags -coverprofile -covermode -coverpkg -cpu -cpuprofile -memprofile -o -p -mod -modfile -ldflags -gcflags -exec -shuffle -vet -C",
  "-v -race -cover -short -failfast -json -a -x -trimpath -msan -asan -benchmem -fullpath",
);
export const PYTEST = knownFlags(
  "-n --numprocesses -p -W -r --cov-report --cov-config --maxfail --tb --junitxml --junit-xml --timeout --durations --log-level --dist --basetemp",
  "-x --exitfirst -v --verbose -q --quiet -s -l --showlocals --cov --no-cov --no-header --no-summary --strict-markers --strict-config --ff --failed-first --nf --new-first --cache-clear --disable-warnings",
);
export const TURBO = knownFlags("--concurrency --cache-dir --log-order --output-logs --env-mode", "--force --continue --no-daemon --daemon --no-cache --summarize --parallel");

const isSwitchedOff = (value: string): boolean => /^(?:false|0)$/.test(value);

function readFlag({ value: word, source }: ShellWord, next: ShellWord | undefined, { values, switches }: KnownFlags): { flag: Flag; usesNext: boolean } | null {
  const [name = word, attached] = word.split(/=(.*)/s);
  if (values.has(name)) {
    if (attached !== undefined) return { flag: { name, value: attached, source }, usesNext: false };
    return next === undefined ? null : { flag: { name, value: next.value, source: `${source} ${next.source}` }, usesNext: true };
  }
  if (switches.has(name)) return attached !== undefined && isSwitchedOff(attached) ? null : { flag: { name, value: attached ?? null, source }, usesNext: false };
  const short = word.slice(0, 2);
  if (/^-\w./.test(word) && values.has(short)) return { flag: { name: short, value: word.slice(2), source }, usesNext: false };
  const isBundle = /^-[A-Za-z]+$/.test(word) && [...word.slice(1)].every((letter) => switches.has(`-${letter}`));
  return isBundle ? { flag: { name: word, value: null, source }, usesNext: false } : null;
}

export function readOptions(words: ShellWord[], known: KnownFlags): Options | null {
  const options: Options = { leading: [], trailing: [], positionals: [] };
  for (let at = 0; at < words.length; at++) {
    const word = words[at]!;
    if (!word.value.startsWith("-")) {
      options.positionals.push(word);
      continue;
    }
    const read = readFlag(word, words[at + 1], known);
    if (read === null) return null;
    if (read.usesNext) at++;
    (options.positionals.length === 0 ? options.leading : options.trailing).push(read.flag);
  }
  return options;
}

export const allFlags = ({ leading, trailing }: Options): Flag[] => [...leading, ...trailing];

export const flagValue = (options: Options, name: string): string | undefined =>
  allFlags(options).findLast((flag) => flag.name === name)?.value ?? undefined;

export const sourcesOf = (parts: readonly { source: string }[]): string[] => parts.map(({ source }) => source);
