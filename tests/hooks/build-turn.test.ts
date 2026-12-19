import { describe, expect, it } from "bun:test";
import { sightTestPhase, type BuildProcess } from "../../src/commands/build-phase.js";
import { removeBuildTurnHook, upsertBuildTurnHook } from "../../src/hooks/claude-settings.js";
import {
  BUILD_TURN_ALLOW_RULE,
  BUILD_TURN_COMMAND_TIMEOUT_MS,
  buildTurnOutput,
  buildTurnPrefix,
  isHeavyBuild,
  type BuildTurnMachine,
} from "../../src/hooks/build-turn.js";

describe("isHeavyBuild", () => {
  it.each([
    "cargo build --release",
    "cargo test -p core",
    "cargo +nightly clippy",
    "cd crates/app && cargo t",
    "RUSTFLAGS=-Dwarnings cargo check",
    "env CARGO_TARGET_DIR=/tmp/t cargo nextest run",
    "./gradlew :kit:allTests",
    "packages/ui/gradlew build",
    "gradle assemble",
    "xcodebuild -scheme App test",
    "swift build",
    "echo start; swift test",
    "(cargo build)",
    "timeout 900 cargo test -p core",
    "nice -n 10 cargo build",
    "cargo --locked build",
    "cargo --manifest-path crates/a/Cargo.toml test",
    'RUSTFLAGS="-D warnings" cargo clippy',
    "cargo llvm-cov --workspace",
    "./gradlew :kit:allTests verifyRoborazziJvm",
  ])("queues %s", (command) => {
    expect(isHeavyBuild(command)).toBe(true);
  });

  it.each([
    "cargo fmt",
    "cargo --version",
    "cargo metadata --format-version 1",
    "git log --grep cargo build",
    "rg 'cargo test' docs",
    "bun test tests/hooks",
    "cat gradle.properties",
    "swift --version",
    `${buildTurnPrefix(8)}cargo build`,
    "rg 'x' src \\\n  cargo build",
    "cargo run --bin server",
    "cargo r",
    "./gradlew bootRun",
    "./gradlew :app:run",
    "./gradlew build --continuous",
    "./gradlew --stop",
    'git commit -m "fix: cargo test now passes"',
    "git commit -F - <<'EOF'\nfix: flaky test\n\ncargo test -p core passes again\nEOF",
    'rg "foo|cargo test" src',
  ])("lets %s through", (command) => {
    expect(isHeavyBuild(command)).toBe(false);
  });
});

describe("buildTurnOutput", () => {
  const machine: BuildTurnMachine = { budget: 16, environmentJobs: undefined, configuredJobs: async () => 8 };
  const bash = (command: string, permission_mode = "default") => ({
    tool_name: "Bash",
    permission_mode,
    tool_input: { command, description: "build", timeout: 600_000 },
  });

  it("raises a short timeout to cover the wait and keeps a longer one", async () => {
    const short = (await buildTurnOutput({ tool_name: "Bash", tool_input: { command: "cargo build", timeout: 120_000 } }, machine)) as {
      hookSpecificOutput: { updatedInput: { timeout: number } };
    };
    expect(short.hookSpecificOutput.updatedInput.timeout).toBe(BUILD_TURN_COMMAND_TIMEOUT_MS);
    const none = (await buildTurnOutput({ tool_name: "Bash", tool_input: { command: "cargo build" } }, machine)) as {
      hookSpecificOutput: { updatedInput: { timeout: number } };
    };
    expect(none.hookSpecificOutput.updatedInput.timeout).toBe(BUILD_TURN_COMMAND_TIMEOUT_MS);
  });

  it("prefixes a heavy build with its cost and keeps every other input field", async () => {
    expect(await buildTurnOutput(bash("cargo test -p core"), machine)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        updatedInput: { command: "project-brain build-turn --pid $$ --cores 8; cargo test -p core", description: "build", timeout: 600_000 },
      },
    });
  });

  it.each([
    ["cargo test && cargo clippy", "project-brain build-turn --pid $$ --cores 8 --until-exit; "],
    ["cargo build -j 3 & cargo test -j 4", "project-brain build-turn --pid $$ --cores 7 --until-exit; "],
    ["cd a && cargo test | tail", "project-brain build-turn --pid $$ --cores 8; "],
  ])("keeps the cores until the shell exits only when several builds share it: %s", async (command, prefix) => {
    expect(await buildTurnOutput(bash(command), machine)).toMatchObject({
      hookSpecificOutput: { updatedInput: { command: prefix + command } },
    });
  });

  it("asks for a resend with the prefix in auto mode instead of rewriting", async () => {
    const output = (await buildTurnOutput(bash("./gradlew build", "auto"), machine)) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(output.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(output.hookSpecificOutput.permissionDecisionReason.endsWith(buildTurnPrefix(16))).toBe(true);
  });

  it("passes light commands, other tools and malformed payloads unchanged", async () => {
    expect(await buildTurnOutput(bash("ls"), machine)).toBeNull();
    expect(await buildTurnOutput({ tool_name: "Read", tool_input: { command: "cargo build" } }, machine)).toBeNull();
    expect(await buildTurnOutput({ tool_name: "Bash", tool_input: { command: 3 } }, machine)).toBeNull();
    expect(await buildTurnOutput(null, machine)).toBeNull();
  });
});

describe("build-turn hook settings", () => {
  it("installs once beside foreign hooks and rules, and removes only its own", () => {
    const foreign = {
      permissions: { allow: ["Bash(cargo test:*)"], deny: [] },
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "mine" }] }] },
    };
    const installed = upsertBuildTurnHook(foreign) as { permissions: { allow: string[] }; hooks: { PreToolUse: unknown[] } };
    expect(installed.hooks.PreToolUse).toHaveLength(2);
    expect(installed.permissions.allow).toEqual(["Bash(cargo test:*)", BUILD_TURN_ALLOW_RULE]);
    expect(upsertBuildTurnHook(installed)).toEqual(installed);
    expect(removeBuildTurnHook(installed)).toEqual(foreign);
  });

  it("leaves no empty permissions block behind on a fresh settings file", () => {
    expect(removeBuildTurnHook(upsertBuildTurnHook({}))).toEqual({ hooks: {} });
  });
});

const SHELL = 100;
const CARGO = 200;
const HASH = "cde9c33ecb56bce2";
const TEST_BINARY = `/w/target/debug/build/term-ui/${HASH}/out/list_memory-${HASH}`;
const LEGACY_TEST_BINARY = `/w/target/debug/deps/list_memory-${HASH}`;

const row = (pid: number, ppid: number, comm: string): BuildProcess => ({ pid, ppid, comm });
const shellRunning = (...rows: BuildProcess[]) => [row(SHELL, 1, "/bin/zsh"), row(101, 1, "rustc"), ...rows];
const cargoRunning = (...children: string[]) =>
  shellRunning(row(CARGO, SHELL, "cargo"), ...children.map((comm, i) => row(300 + i, CARGO, comm)));

describe("sightTestPhase", () => {
  it.each<[string, BuildProcess[]]>([
    ["cargo's build-dir layout", cargoRunning(TEST_BINARY)],
    ["cargo's deps layout", cargoRunning(LEGACY_TEST_BINARY)],
    ["a test binary with helpers of its own", [...cargoRunning(TEST_BINARY), row(400, 300, "/bin/zsh")]],
    ["cargo under a wrapper", shellRunning(row(150, SHELL, "cargo-llvm-cov"), row(CARGO, 150, "cargo"), row(300, CARGO, TEST_BINARY))],
  ])("sees the test phase with %s", (_name, rows) => {
    expect(sightTestPhase(rows, SHELL, null)).toEqual({ runnerPid: CARGO, polls: 1 });
  });

  it("sees the test phase when the shell replaced itself with cargo", () => {
    const rows = [row(SHELL, 1, "cargo"), row(300, SHELL, TEST_BINARY)];
    expect(sightTestPhase(rows, SHELL, null)).toEqual({ runnerPid: SHELL, polls: 1 });
  });

  it.each<[string, BuildProcess[]]>([
    ["no cargo yet", shellRunning()],
    ["cargo resolving dependencies or waiting for its target directory", cargoRunning()],
    ["rustc", cargoRunning("/usr/lib/rustlib/bin/rustc")],
    ["rustdoc compiling doc tests", cargoRunning("rustdoc")],
    ["clippy", cargoRunning("clippy-driver")],
    ["a build script in the build-dir layout", cargoRunning(`/w/target/debug/build/ring/${HASH}/out/build_script_build`)],
    ["a build script in the deps layout", cargoRunning(`/w/target/debug/build/ring-${HASH}/build-script-build`)],
    ["a hashed build script", cargoRunning(`/w/target/debug/build/ring/${HASH}/out/build_script_build-${HASH}`)],
    ["a test binary while a linker runs", cargoRunning(TEST_BINARY, "/usr/bin/ld")],
    ["a test that compiles", [...cargoRunning(TEST_BINARY), row(400, 300, "/usr/bin/clang-18")]],
    ["a second cargo that has not started compiling", [...cargoRunning(TEST_BINARY), row(201, SHELL, "cargo")]],
    ["gradle beside the tests", [...cargoRunning(TEST_BINARY), row(201, SHELL, "/usr/bin/java")]],
    ["gradle alone", shellRunning(row(CARGO, SHELL, "/usr/bin/java"))],
    ["xcodebuild", shellRunning(row(CARGO, SHELL, "/usr/bin/xcodebuild"))],
    ["swift test", shellRunning(row(CARGO, SHELL, "/usr/bin/swift-test"), row(300, CARGO, "/usr/bin/xctest"))],
    ["a test binary cargo did not start", shellRunning(row(300, SHELL, TEST_BINARY))],
    ["a holder missing from the table", [row(CARGO, 1, "cargo"), row(300, CARGO, TEST_BINARY)]],
  ])("does not see it with %s", (_name, rows) => {
    expect(sightTestPhase(rows, SHELL, null)).toBeNull();
  });

  it("keeps counting between two test binaries of the same cargo", () => {
    const first = sightTestPhase(cargoRunning(TEST_BINARY), SHELL, null);
    expect(sightTestPhase(cargoRunning(), SHELL, first)).toEqual({ runnerPid: CARGO, polls: 2 });
  });

  it("starts over when cargo compiles again or another cargo follows", () => {
    const seen = { runnerPid: CARGO, polls: 2 };
    expect(sightTestPhase(cargoRunning("rustc"), SHELL, seen)).toBeNull();
    expect(sightTestPhase(shellRunning(row(201, SHELL, "cargo")), SHELL, seen)).toBeNull();
  });
});
