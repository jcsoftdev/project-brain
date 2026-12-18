import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseShellPid, takeBuildTurn } from "../../src/commands/build-turn.js";
import { removeBuildTurnHook, upsertBuildTurnHook } from "../../src/hooks/claude-settings.js";
import {
  BUILD_TURN_ALLOW_RULE,
  BUILD_TURN_COMMAND_TIMEOUT_MS,
  BUILD_TURN_PREFIX,
  buildTurnOutput,
  isHeavyBuild,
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
    `${BUILD_TURN_PREFIX}cargo build`,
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
  const bash = (command: string, permission_mode = "default") => ({
    tool_name: "Bash",
    permission_mode,
    tool_input: { command, description: "build", timeout: 600_000 },
  });

  it("raises a short timeout to cover the wait and keeps a longer one", () => {
    const short = buildTurnOutput({ tool_name: "Bash", tool_input: { command: "cargo build", timeout: 120_000 } }) as {
      hookSpecificOutput: { updatedInput: { timeout: number } };
    };
    expect(short.hookSpecificOutput.updatedInput.timeout).toBe(BUILD_TURN_COMMAND_TIMEOUT_MS);
    const none = buildTurnOutput({ tool_name: "Bash", tool_input: { command: "cargo build" } }) as {
      hookSpecificOutput: { updatedInput: { timeout: number } };
    };
    expect(none.hookSpecificOutput.updatedInput.timeout).toBe(BUILD_TURN_COMMAND_TIMEOUT_MS);
  });

  it("prefixes a heavy build and keeps every other input field", () => {
    expect(buildTurnOutput(bash("cargo test -p core"))).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        updatedInput: { command: `${BUILD_TURN_PREFIX}cargo test -p core`, description: "build", timeout: 600_000 },
      },
    });
  });

  it("asks for a resend with the prefix in auto mode instead of rewriting", () => {
    const output = buildTurnOutput(bash("./gradlew build", "auto")) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(output.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(output.hookSpecificOutput.permissionDecisionReason.endsWith(BUILD_TURN_PREFIX)).toBe(true);
  });

  it("passes light commands, other tools and malformed payloads unchanged", () => {
    expect(buildTurnOutput(bash("ls"))).toBeNull();
    expect(buildTurnOutput({ tool_name: "Read", tool_input: { command: "cargo build" } })).toBeNull();
    expect(buildTurnOutput({ tool_name: "Bash", tool_input: { command: 3 } })).toBeNull();
    expect(buildTurnOutput(null)).toBeNull();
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

describe("takeBuildTurn", () => {
  let dataDir: string;
  const sleepers: Bun.Subprocess[] = [];
  const liveShell = () => {
    const proc = Bun.spawn(["sleep", "30"]);
    sleepers.push(proc);
    return proc;
  };

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "pb-build-turn-"));
  });
  afterEach(async () => {
    for (const proc of sleepers.splice(0)) proc.kill();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("waits while another live shell holds the turn and takes it once that shell exits", async () => {
    const first = liveShell();
    const second = liveShell();
    const lines: string[] = [];
    expect(await takeBuildTurn(first.pid, { dataDir })).toBe("taken");

    let settled = false;
    const waiting = takeBuildTurn(second.pid, { dataDir, pollMs: 20, log: (l) => lines.push(l) }).then((outcome) => {
      settled = true;
      return outcome;
    });
    await Bun.sleep(150);
    expect(settled).toBe(false);
    expect(lines.join("\n")).toContain(`shell pid ${first.pid}`);

    first.kill();
    await first.exited;
    expect(await waiting).toBe("taken");
  });

  it("lets the holding shell take the turn again", async () => {
    const shell = liveShell();
    expect(await takeBuildTurn(shell.pid, { dataDir })).toBe("taken");
    expect(await takeBuildTurn(shell.pid, { dataDir, maxWaitMs: 0 })).toBe("taken");
  });

  it("gives up after the maximum wait so the build still runs", async () => {
    const holder = liveShell();
    const lines: string[] = [];
    await takeBuildTurn(holder.pid, { dataDir });
    expect(await takeBuildTurn(liveShell().pid, { dataDir, pollMs: 10, maxWaitMs: 50, log: (l) => lines.push(l) })).toBe("gave-up");
    expect(lines.at(-1)).toContain("building anyway");
  });

  it("reads the shell pid from --pid and rejects anything else", () => {
    expect(parseShellPid(["--pid", "4242"])).toBe(4242);
    expect(parseShellPid(["--pid", "$$"])).toBeNull();
    expect(parseShellPid([])).toBeNull();
  });
});
