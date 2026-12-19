import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildTurnOutput } from "../../src/hooks/build-turn.js";
import { FULL_SUITE_MARK, scopedTestsOutput, SMALL_SUITE_TEST_FILES, systemProbe } from "../../src/hooks/scoped-tests.js";
import { shellCommands } from "../../src/hooks/shell-command.js";
import { wholeSuiteCandidates } from "../../src/hooks/test-runners.js";
import { scopedForm } from "../../src/hooks/test-suggestion.js";

const candidates = (command: string) => wholeSuiteCandidates(shellCommands(command, "/w"));

describe("wholeSuiteCandidates", () => {
  it.each<[string, string]>([
    ["cargo test", "cargo"],
    ["cargo +nightly t --release -- --test-threads 1", "cargo"],
    ["cargo test --workspace --exclude slow", "cargo"],
    ["cargo nextest run --no-fail-fast", "nextest"],
    ["./gradlew clean test -x lint", "gradle"],
    ["gradle check", "gradle"],
    ["xcodebuild -scheme App -destination 'platform=iOS Simulator,name=iPhone 17' test", "xcodebuild"],
    ["swift test --parallel", "swift"],
    ["bun test --coverage", "bun"],
    ["bun --cwd web test", "bun"],
    ["vitest", "vitest"],
    ["npx vitest run --reporter dot", "vitest"],
    ["pnpm exec jest --ci", "jest"],
    ["./node_modules/.bin/jest", "jest"],
    ["bunx playwright test --workers=2", "playwright"],
    ["pytest -x -n 4", "pytest"],
    ["uv run pytest", "pytest"],
    ["python3 -m pytest -q", "pytest"],
    ["npm test", "script"],
    ["npm t", "script"],
    ["pnpm -r test", "script"],
    ["yarn test", "script"],
    ["bun run test", "script"],
    ["turbo run test", "turbo"],
    ["time CI=1 bun test 2>&1 | tail -20", "bun"],
    ["bun run build && bun test", "bun"],
    ["bun test > out.log", "bun"],
    ["(cd web && bun install) && bun test", "bun"],
    ["[[ -d dist || $x =~ (a|jest) ]] && bun test", "bun"],
    ["git commit -m \"fix: don't\"; bun test", "bun"],
  ])("reads %s as a whole %s run", (command, runner) => {
    const [run, ...others] = candidates(command);
    expect(run?.runner as string).toBe(runner);
    expect(run?.paths).toEqual([]);
    expect(others).toEqual([]);
  });

  it.each([
    "cargo test -p core",
    "cargo test -pcore",
    "cargo test parses_dates",
    "cargo test -- parses_dates",
    "cargo test --test api",
    "cargo test --no-run",
    "cargo build --workspace",
    "cargo nextest run -p core",
    "cargo nextest run -E 'test(parses)'",
    "cargo nextest list",
    "./gradlew :app:test",
    "./gradlew test --tests 'com.x.FooTest'",
    "./gradlew assemble",
    "xcodebuild test -scheme App -only-testing:AppTests/FooTests",
    "xcodebuild -scheme App build",
    "swift test --filter FooTests",
    "swift build",
    "bun test --changed",
    "bun test -t 'parses dates'",
    "vitest run --changed",
    "vitest related src/a.ts --run",
    "jest --onlyChanged",
    "jest --findRelatedTests src/a.ts",
    "playwright test --grep login",
    "playwright test --only-changed",
    "go test",
    "go test ./pkg/a",
    "go test -run TestFoo ./...",
    "pytest -k dates",
    "pytest --lf",
    "npm test -w packages/a",
    "pnpm --filter web test",
    "turbo run test --affected",
    "turbo run test --filter=web",
    "npm run build",
    "npm run test:unit",
    "bun test $(git diff --name-only)",
    "cd $DIR && bun test",
    "echo 'bun test'",
    'git commit -m "run cargo test --workspace"',
    "git commit -F - <<'EOF'\nfix\n\ncargo test --workspace passes\nEOF",
    "rg 'npm test' README.md",
    "ls # bun test",
    "unknown-runner test",
    "command -v jest",
    "jest --clearCache",
    "jest --watch",
    "vitest watch",
    "vitest --watch",
    "vitest run --config vitest.unit.config.ts",
    "playwright test --project=smoke",
    "npm test --dry-run",
    "pytest -m smoke",
    "./gradlew check -x test",
    "./gradlew help --task test",
    "./gradlew test --continuous",
    "cargo test --doc",
    "cargo test -- --ignored",
    "grep -rn mocha\\|jest .",
    "case $x in\n  jest|vitest) echo;;\nesac",
    "runners=(jest vitest)",
    "cat <<\\EOF > a.sh\nbun test\nEOF",
    "cat <<'END-MSG'\nbun test\nEND-MSG",
    "git commit -m \"fix: don't\" -m 'Body:\nnpm test\n'",
    "git commit -m \"$(cat <<'EOF'\nfix: it's\n\nbun test\nEOF\n)\"",
    "pushd web; bun test",
    "echo $(bun test)",
    "bun test 'unterminated",
  ])("lets %s through", (command) => {
    expect(candidates(command)).toEqual([]);
  });

  it("reads a recursive go pattern as the tree it names", () => {
    expect(candidates("go test -race -count=1 ./...")).toMatchObject([{ runner: "go", paths: ["."] }]);
    expect(candidates("go test ./pkg/...")).toMatchObject([{ runner: "go", paths: ["./pkg"] }]);
  });

  it("honours a leading cd and keeps file arguments for the reach check", () => {
    expect(candidates("cd web && bun test src/a.test.ts 'my file.test.ts'")).toMatchObject([
      { directory: "/w/web", paths: ["src/a.test.ts", "my file.test.ts"] },
    ]);
    expect(candidates("cargo test --manifest-path crates/a/Cargo.toml")[0]?.directory).toBe("/w/crates/a");
  });
});

describe("shellCommands", () => {
  it("reads 20,000 unquoted lines in well under a second", () => {
    const started = performance.now();
    const commands = shellCommands(`${"cd a; echo test\n".repeat(20_000)}bun test`, "/w");
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(commands).toHaveLength(40_001);
  });

  it("restores the directory after a subshell", () => {
    expect(candidates("(cd web && bun install) && bun test")[0]?.directory).toBe("/w");
  });
});

describe("scopedForm", () => {
  const base = "abc123";

  it.each<[string, string[], string]>([
    ["cargo test --workspace --exclude slow", ["core", "api"], "cargo test -p core -p api"],
    [
      "cargo +nightly test --features x --manifest-path rust/Cargo.toml -- --nocapture",
      ["core"],
      "cargo +nightly test -p core --features x --manifest-path rust/Cargo.toml -- --nocapture",
    ],
    ["cargo test", [], "cargo test -p <crate>"],
    ["cargo nextest run --no-fail-fast", ["core"], "cargo nextest run -p core --no-fail-fast"],
    ["./gradlew clean testDebugUnitTest -x lint", [":app:ui"], "./gradlew :app:ui:testDebugUnitTest -x lint"],
    ["./gradlew allTests", [], "./gradlew :<module>:allTests"],
    ["./gradlew test", [], "./gradlew :<module>:test --tests '<TestClass>'"],
    [
      "xcodebuild -scheme App -destination 'platform=iOS Simulator,name=iPhone 17' test",
      ["FooTests"],
      "xcodebuild -scheme App -destination 'platform=iOS Simulator,name=iPhone 17' test -only-testing:<TestTarget>/FooTests",
    ],
    ["swift test --parallel", ["FooTests", "BarTests"], "swift test --filter 'FooTests|BarTests' --parallel"],
    ["CI=1 bun --cwd web test --coverage", ["a.test.ts"], "CI=1 bun --cwd web test a.test.ts --coverage"],
    ["bun test", [], "bun test --changed=abc123"],
    ["npx vitest --coverage", [], "npx vitest run --changed=abc123 --coverage"],
    ["npx jest", [], "npx jest --changedSince=abc123"],
    ["npx playwright test", [], "npx playwright test --only-changed=abc123"],
    ["go test -race ./...", ["./pkg/a"], "go test -race ./pkg/a"],
    ["uv run pytest -q", ["tests/test_a.py"], "uv run pytest tests/test_a.py -q"],
    ["pytest", [], "pytest <test file>"],
    ["turbo run lint test", [], "turbo run lint test --filter='...[abc123]'"],
  ])("suggests for %s with %j", (command, targets, expected) => {
    const [run] = candidates(command);
    if (run === undefined || run.runner === "script") throw new Error(command);
    expect(scopedForm(run, { targets, base, hasModules: true })).toBe(expected);
  });

  it("asks for a file when no base commit is known", () => {
    const [run] = candidates("bun test");
    if (run === undefined || run.runner === "script") throw new Error("bun test");
    expect(scopedForm(run, { targets: [], base: null, hasModules: false })).toBe("bun test <test file>");
  });
});

describe("scopedTestsOutput", () => {
  let root: string;
  const files = async (entries: Record<string, string>) => {
    for (const [path, text] of Object.entries(entries)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text);
    }
  };
  const git = async (...args: string[]) => {
    const proc = Bun.spawn(["git", "-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdout: "ignore", stderr: "ignore" });
    expect(await proc.exited).toBe(0);
  };
  const suite = (count: number, directory: string, extension = ".test.ts") =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`${directory}/t${i}${extension}`, ""]));
  const payload = (command: string, over: object = {}) => ({ tool_name: "Bash", cwd: root, tool_input: { command }, ...over });
  const reasonFor = async (command: string, over: object = {}) => {
    const output = (await scopedTestsOutput(payload(command, over))) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    } | null;
    if (output !== null) expect(output.hookSpecificOutput.permissionDecision).toBe("deny");
    return output?.hookSpecificOutput.permissionDecisionReason ?? null;
  };

  const commitAll = async () => {
    await git("add", ".");
    await git("commit", "-qm", "work");
  };
  const suggestionFor = async (command: string) => {
    const reason = await reasonFor(command);
    return /Scoped: `(.*?)`(?: \(|$)/m.exec(reason ?? "")?.[1] ?? null;
  };
  const baseOf = async () => (await new Response(Bun.spawn(["git", "-C", root, "merge-base", "HEAD", "main"]).stdout).text()).slice(0, 12);

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pb-scoped-tests-"));
    await git("init", "-q", "-b", "main");
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it("stops a whole suite once and lets the same command through with the mark", async () => {
    await files({ ...suite(SMALL_SUITE_TEST_FILES, "tests"), "package.json": '{"scripts":{"test":"bun test"}}' });
    await git("add", ".");
    for (const command of ["bun test", "bun test tests", "bun test ./", "npm test", "bun run build; bun test 2>&1 | tail"]) {
      const reason = await reasonFor(command);
      expect(reason).toContain(`${SMALL_SUITE_TEST_FILES} test files`);
      expect(reason).toContain(FULL_SUITE_MARK);
      expect(await reasonFor(`${command} ${FULL_SUITE_MARK}`)).toBeNull();
    }
    expect(await reasonFor(`cat <<EOF\nx\nEOF\nbun test\n${FULL_SUITE_MARK}`)).toBeNull();
    expect(await reasonFor(`git commit -m 'why\n${FULL_SUITE_MARK}\n' && bun test`)).not.toBeNull();
  });

  it("passes a file, a subdirectory and a small project", async () => {
    await files({ ...suite(SMALL_SUITE_TEST_FILES, "tests/a"), ...suite(SMALL_SUITE_TEST_FILES, "tests/b", ".spec.ts") });
    await git("add", ".");
    expect(await reasonFor("bun test")).not.toBeNull();
    expect(await reasonFor("bun test tests/a")).toBeNull();
    expect(await reasonFor("bun test tests/a/t1.test.ts")).toBeNull();
    expect(await reasonFor("cd tests/a && bun test")).toBeNull();
    expect(await reasonFor(`cd ${tmpdir()} && bun test`)).toBeNull();
    await git("rm", "-rq", "--cached", "tests/b", "tests/a/t0.test.ts");
    expect(await reasonFor("bun test")).toBeNull();
  });

  it("passes a script the package does not define", async () => {
    await files({ ...suite(30, "tests"), "package.json": "{}" });
    await git("add", ".");
    expect(await reasonFor("npm test")).toBeNull();
  });

  it("stops cargo test at a workspace root only, and names the changed crates", async () => {
    const crate = (name: string) => ({
      [`crates/${name}/Cargo.toml`]: `[package]\nname = "${name}"\n`,
      ...Object.fromEntries(Array.from({ length: SMALL_SUITE_TEST_FILES }, (_, i) => [`crates/${name}/src/m${i}.rs`, "#[test]\nfn works() {}\n"])),
    });
    await files({ "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n', ...crate("core"), ...crate("api") });
    await git("add", ".");
    await git("commit", "-qm", "start");
    await files({ "crates/core/src/m1.rs": "#[test]\nfn changed() {}\n" });
    expect(await reasonFor("cargo test")).toContain("cargo test -p core`");
    expect(await reasonFor("cd crates/core && cargo test --workspace")).not.toBeNull();
    expect(await reasonFor("cd crates/core && cargo test")).toBeNull();
    expect(await reasonFor("cargo test -p core")).toBeNull();
    expect(await suggestionFor("cd crates/core && cargo test --workspace --features x")).toBe("cd crates/core && cargo test -p core --features x");
    expect(await reasonFor("cargo test --workspace --exclude api")).toBeNull();

    await files({ "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\ndefault-members = ["crates/api"]\n' });
    expect(await reasonFor("cargo test")).toBeNull();
  });

  it("names only crates of the workspace, and none when a changed crate may belong to it", async () => {
    const tests = Object.fromEntries(Array.from({ length: SMALL_SUITE_TEST_FILES }, (_, i) => [`crates/core/src/m${i}.rs`, "#[test]\nfn works() {}\n"]));
    await files({
      "Cargo.toml": '[package]\nname = "app"\n[workspace]\nmembers = ["crates/*"]\nexclude = ["fuzz"]\n',
      "crates/core/Cargo.toml": '[package]\nname = "core"\n',
      "fuzz/Cargo.toml": '[package]\nname = "myfuzz"\n',
      "tools/Cargo.toml": '[package]\nname = "tools"\n',
      ...tests,
    });
    await commitAll();
    await files({ "crates/core/src/m1.rs": "#[test]\nfn changed() {}\n", "fuzz/src/lib.rs": "" });
    expect(await reasonFor("cargo test")).toBeNull();
    expect(await suggestionFor("cargo test --workspace")).toBe("cargo test -p core");
    await files({ "tools/src/lib.rs": "" });
    expect(await suggestionFor("cargo test --workspace")).toBe("cargo test -p <crate>");
  });

  it("names the declared Gradle modules that changed, with the requested task", async () => {
    const module = (path: string) => ({
      [`${path}/build.gradle.kts`]: "",
      ...Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`${path}/src/test/kotlin/F${i}Test.kt`, ""])),
    });
    await files({
      "settings.gradle.kts": 'includeBuild("build-logic")\ninclude(":shared", ":feature:login")\n',
      "build-logic/settings.gradle.kts": 'include(":convention")\n',
      "build-logic/convention/build.gradle.kts": "",
      ...module("shared"),
      ...module("feature/login"),
    });
    await commitAll();
    await files({ "feature/login/src/main/kotlin/A.kt": "", "build-logic/convention/src/P.kt": "" });
    expect(await suggestionFor("./gradlew allTests")).toBe("./gradlew :feature:login:allTests");
    await files({ "legacy/build.gradle": "", "legacy/src/B.kt": "" });
    expect(await suggestionFor("./gradlew testDebugUnitTest")).toBe("./gradlew :<module>:testDebugUnitTest --tests '<TestClass>'");
  });

  it("names the changed packages that define the script at a JavaScript workspace root", async () => {
    const member = (name: string, scripts: object) => ({ [`packages/${name}/package.json`]: JSON.stringify({ name: `@a/${name}`, scripts }) });
    await files({
      ...suite(30, "packages/web/src"),
      ...member("web", { test: "vitest run" }),
      ...member("config", {}),
      "pnpm-workspace.yaml": "packages: [packages/*]\n",
      "package.json": '{"name":"root","scripts":{"test":"turbo run test"}}',
      "root.ts": "",
    });
    await git("add", ".");
    await git("commit", "-qm", "start");
    expect(await reasonFor("pnpm test")).toContain("pnpm --filter <package> run test`");
    await files({ "packages/web/src/a.ts": "", "packages/config/a.ts": "", "root.ts": "export {};" });
    const reason = await reasonFor("pnpm -r test");
    expect(reason).toContain("pnpm --filter @a/web run test`");
    expect(await reasonFor("pnpm --filter @a/web run test")).toBeNull();
    await files({ "examples/demo/package.json": '{"name":"demo","scripts":{"test":"vitest"}}', "examples/demo/a.ts": "" });
    expect(await suggestionFor("pnpm test")).toBe("pnpm --filter @a/web run test");
  });

  it("asks for a test class in a Gradle project without modules", async () => {
    await files({ ...suite(30, "src/test/kotlin", "Test.kt"), "settings.gradle.kts": 'rootProject.name = "solo"\n', "build.gradle.kts": "" });
    await commitAll();
    await files({ "src/main/kotlin/A.kt": "" });
    expect(await suggestionFor("./gradlew test")).toBe("./gradlew test --tests '<TestClass>'");
  });

  it("names files when the root script runs the suite itself or the workspace file only holds settings", async () => {
    await files({
      ...suite(30, "packages/web/src"),
      "packages/web/package.json": '{"name":"web"}',
      "package.json": '{"workspaces":["packages/*"],"scripts":{"test":"bun test"}}',
      "pnpm-workspace.yaml": "onlyBuiltDependencies: [esbuild]\n",
    });
    await commitAll();
    await files({ "packages/web/src/t1.test.ts": "// changed" });
    expect(await suggestionFor("npm test")).toBe("npm run test -- packages/web/src/t1.test.ts");
    expect(await suggestionFor("pnpm test")).toBe("pnpm run test packages/web/src/t1.test.ts");
    expect(await reasonFor("npm run test --workspaces")).toBeNull();
  });

  it.each<[string, string, string | null]>([
    ["bun test tests && echo done", "npm test", "bun test tests/t1.test.ts"],
    ["bun run build && bun test", "npm test", "npm run test -- tests/t1.test.ts"],
    ["NODE_ENV=test vitest run --coverage", "timeout 60 pnpm test", "timeout 60 env NODE_ENV=test pnpm exec vitest run tests/t1.test.ts --coverage"],
    ["vitest", "cd tests && yarn test --silent", "yarn run test tests/t1.test.ts --silent"],
    ["npm run test:all", "npm test", "npm run test:all -- tests/t1.test.ts"],
    ["bun test tests/t1.test.ts", "npm test", null],
    ["vitest run --config unit.config.ts", "npm test", null],
    ["bun test", "npm test -- --watch", null],
    ["lerna run test", "npm test", null],
  ])("reads the body %s behind %s", async (body, command, expected) => {
    await files({ ...suite(30, "tests"), "package.json": JSON.stringify({ scripts: { test: body, "test:all": "bun test" } }) });
    await commitAll();
    await files({ "tests/t1.test.ts": "// changed" });
    expect(await suggestionFor(command)).toBe(expected);
  });

  it("finds the changes committed on the branch and compares from where it left the default branch", async () => {
    await files(suite(30, "tests"));
    await commitAll();
    await git("switch", "-qc", "feature");
    await files(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`tests/t${i}.test.ts`, "// changed"])));
    await commitAll();
    expect(await suggestionFor("bun test")).toBe(`bun test --changed=${await baseOf()}`);
    await files(Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`tests/t${i}.test.ts`, ""])));
    expect(await suggestionFor("bun test")).toBe("bun test tests/t10.test.ts");
    await git("branch", "-m", "main", "trunk");
    expect(await suggestionFor("bun test")).toBe("bun test <test file>");
  });

  it("filters Swift tests only by classes the changed files declare", async () => {
    await files({ ...suite(30, "Tests/AppTests", "Tests.swift"), "Package.swift": "" });
    await commitAll();
    await files({ "Tests/AppTests/ParserTests.swift": "final class ParserTests: XCTestCase {}" });
    expect(await suggestionFor("swift test")).toBe("swift test --filter 'ParserTests'");
    await files({ "Tests/AppTests/OtherTests.swift": "struct LexerTests {}" });
    expect(await suggestionFor("swift test")).toBe("swift test --filter '<TestClass>'");
  });

  it("suggests the changed tests and the tests named after changed sources, relative to the directory", async () => {
    await files({ ...suite(30, "web/tests"), "web/src/parser.ts": "", "web/tests/parser.test.ts": "" });
    await git("add", ".");
    await git("commit", "-qm", "start");
    await files({ "web/src/parser.ts": "export {};", "web/tests/new.test.ts": "", "web/tests/$(id).test.ts": "" });
    expect(await reasonFor("cd web && bun test")).toContain(`cd web && bun test --changed=${await baseOf()}`);
    await rm(join(root, "web/tests/$(id).test.ts"));
    expect(await reasonFor("cd web && bun test")).toContain("`cd web && bun test tests/new.test.ts tests/parser.test.ts`");
  });

  it("settles with build turns: both hooks answer the first call, the resend with both changes runs", async () => {
    await files({
      "Cargo.toml": '[workspace]\nmembers = ["core"]\n',
      "core/Cargo.toml": '[package]\nname = "core"\n',
      ...Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`core/src/m${i}.rs`, "#[test]\nfn t() {}\n"])),
    });
    await git("add", ".");
    const machine = { budget: 16, environmentJobs: undefined, configuredJobs: async () => 8 };
    const auto = { permission_mode: "auto" };
    expect(await buildTurnOutput(payload("cargo test", auto), machine)).not.toBeNull();
    expect(await reasonFor("cargo test", auto)).toContain("make both changes in the same resend");

    const prefix = "project-brain build-turn --pid $$ --cores 8; ";
    expect(await reasonFor(`${prefix}cargo test`, auto)).not.toContain("make both changes");
    const resent = payload(`${prefix}cargo test ${FULL_SUITE_MARK}`, auto);
    expect(await buildTurnOutput(resent, machine)).toBeNull();
    expect(await scopedTestsOutput(resent)).toBeNull();
  });

  it("lets the command run when the project or the payload cannot be read", async () => {
    await files(suite(30, "tests"));
    expect(await reasonFor("bun test")).toBeNull();
    await git("add", ".");
    expect(await reasonFor("bun test", { cwd: join(root, "missing") })).toBeNull();
    const broken = { ...systemProbe, git: () => Promise.reject(new Error("git")) };
    expect(await scopedTestsOutput(payload("bun test"), broken)).toBeNull();
    expect(await scopedTestsOutput(payload("bun test"), { ...systemProbe, git: async () => null })).toBeNull();
    for (const odd of [null, {}, { tool_name: "Read", tool_input: { command: "bun test" } }, { tool_name: "Bash", tool_input: { command: 3 } }])
      expect(await scopedTestsOutput(odd)).toBeNull();
  });
});
