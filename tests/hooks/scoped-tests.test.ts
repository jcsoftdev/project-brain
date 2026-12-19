import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildTurnOutput } from "../../src/hooks/build-turn.js";
import { FULL_SUITE_MARK, scopedForm, scopedTestsOutput, SMALL_SUITE_TEST_FILES, systemProbe } from "../../src/hooks/scoped-tests.js";
import { shellCommands } from "../../src/hooks/shell-command.js";
import { wholeSuiteCandidates, type TestRun } from "../../src/hooks/test-runners.js";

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
    ["bunx playwright test --project=chromium", "playwright"],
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

describe("scopedForm", () => {
  const run = (runner: TestRun["runner"], invocation: string, script: string | null = null): TestRun => ({
    runner,
    invocation,
    script,
    kind: "js",
    directory: "/w",
    paths: [],
    everyPackage: false,
  });

  it.each<[TestRun, string[], string]>([
    [run("cargo", "cargo"), ["core", "api"], "cargo test -p core -p api"],
    [run("cargo", "cargo"), [], "cargo test -p <crate>"],
    [run("nextest", "cargo"), ["core"], "cargo nextest run -p core"],
    [run("gradle", "./gradlew"), ["app/ui"], "./gradlew :app:ui:test"],
    [run("gradle", "./gradlew"), [], "./gradlew :<module>:test --tests '<TestClass>'"],
    [run("xcodebuild", "xcodebuild"), ["FooTests"], "xcodebuild test <same options> -only-testing:<TestTarget>/FooTests"],
    [run("swift", "swift"), ["FooTests", "BarTests"], "swift test --filter 'FooTests|BarTests'"],
    [run("bun", "bun"), ["a.test.ts"], "bun test a.test.ts"],
    [run("bun", "bun"), [], "bun test --changed"],
    [run("vitest", "npx vitest"), [], "npx vitest run --changed"],
    [run("jest", "npx jest"), [], "npx jest --onlyChanged"],
    [run("playwright", "npx playwright"), [], "npx playwright test --only-changed"],
    [run("go", "go"), ["./pkg/a"], "go test ./pkg/a"],
    [run("pytest", "uv run pytest"), ["tests/test_a.py"], "uv run pytest tests/test_a.py"],
    [run("script", "npm", "test"), ["a.test.ts"], "npm run test -- a.test.ts"],
    [run("script", "pnpm", "test"), ["a.test.ts"], "pnpm run test a.test.ts"],
    [run("workspace-script", "pnpm", "test"), ["@a/web", "@a/db"], "pnpm --filter @a/web --filter @a/db run test"],
    [run("workspace-script", "pnpm", "test"), [], "pnpm --filter <package> run test"],
    [run("workspace-script", "npm", "test"), ["web", "db"], "npm run test -w web -w db"],
    [run("workspace-script", "yarn", "test"), ["web", "db"], "yarn workspace web run test && yarn workspace db run test"],
    [run("workspace-script", "bun", "test"), ["web"], "bun run --filter web test"],
    [run("turbo", "turbo"), [], "turbo run test --affected"],
  ])("suggests for %o", (suite, targets, expected) => {
    expect(scopedForm(suite, targets)).toBe(expected);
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

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pb-scoped-tests-"));
    await git("init", "-q");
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
  });

  it("suggests the changed tests and the tests named after changed sources, relative to the directory", async () => {
    await files({ ...suite(30, "web/tests"), "web/src/parser.ts": "", "web/tests/parser.test.ts": "" });
    await git("add", ".");
    await git("commit", "-qm", "start");
    await files({ "web/src/parser.ts": "export {};", "web/tests/new.test.ts": "", "web/tests/$(id).test.ts": "" });
    expect(await reasonFor("cd web && bun test")).toContain("bun test --changed");
    await rm(join(root, "web/tests/$(id).test.ts"));
    expect(await reasonFor("cd web && bun test")).toContain("bun test tests/new.test.ts tests/parser.test.ts`");
  });

  it("settles with build turns: both hooks answer the first call, the resend with both changes runs", async () => {
    await files({ "Cargo.toml": "[workspace]\n", ...Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`src/m${i}.rs`, "#[test]\nfn t() {}\n"])) });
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
