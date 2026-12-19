import { availableParallelism } from "node:os";
import { buildCost, configuredCargoJobs, type HeavyBuild, type JobsSources } from "../commands/build-cost.js";
import { COMMAND_START, directoryAt, ENV_ASSIGNMENTS, segmentAfter, withQuotedTextMasked, WRAPPERS } from "./shell-command.js";

export const buildTurnPrefix = (cores: number, untilExit = false): string =>
  `project-brain build-turn --pid $$ --cores ${cores}${untilExit ? " --until-exit" : ""}; `;
export const BUILD_TURN_ALLOW_RULE = "Bash(project-brain build-turn:*)";
export const BUILD_TURN_COMMAND_TIMEOUT_MS = 600_000;

const CARGO_FLAGS = String.raw`(?:\+\S+\s+)?(?:-\S+\s+(?:[^-\s]\S*\s+)?)*`;
const CARGO_COMPILE = String.raw`cargo\s+${CARGO_FLAGS}(?:build|b|test|t|check|c|clippy|bench|nextest|doc|install|llvm-cov)\b`;
const GRADLE = String.raw`(?:\S*\/)?gradlew\b|gradle\b`;
const APPLE = String.raw`xcodebuild\b|swift\s+(?:build|test)\b`;
const HEAVY_BUILD = new RegExp(
  `${COMMAND_START}${ENV_ASSIGNMENTS}${WRAPPERS}${ENV_ASSIGNMENTS}(?:(?<cargo>${CARGO_COMPILE})|(?<gradle>${GRADLE})|(?<apple>${APPLE}))`,
  "g",
);
const GRADLE_WITHOUT_COMPILE = /(?:\bbootRun\b|(?:^|\s|:)run\b|--continuous\b|\s-t\b|--stop\b|--version\b|--status\b)/;
const CARGO_JOBS_VALUE = String.raw`CARGO_BUILD_JOBS=([^\s;&|)]+)`;
const OWN_CARGO_JOBS = new RegExp(`(?<![\\w=])${CARGO_JOBS_VALUE}`, "g");
const EXPORTED_CARGO_JOBS = new RegExp(`${COMMAND_START}export\\s+(?:[^\\s;&|]+\\s+)*?${CARGO_JOBS_VALUE}`, "g");
const BACKGROUND_OPERATOR = /(?<![&|<>])&(?![&>])/g;

const RESEND_WITH =
  "Auto mode refuses a command a hook rewrites. This one is a heavy build, and heavy builds share the cores of this " +
  "machine across every session so they never oversubscribe them. Send the same command again, starting " +
  `with this prefix verbatim, and with a timeout of ${BUILD_TURN_COMMAND_TIMEOUT_MS} ms (it waits for free cores, then runs your command unchanged):`;

function inlineCargoJobs(ownPrefix: string, before: string): string | null {
  const assignments = [...before.matchAll(EXPORTED_CARGO_JOBS), ...ownPrefix.matchAll(OWN_CARGO_JOBS)];
  return assignments.at(-1)?.[1] ?? null;
}

export function heavyBuilds(command: string, cwd: string): HeavyBuild[] {
  if (command.includes("project-brain build-turn")) return [];
  const code = withQuotedTextMasked(command);
  return [...code.matchAll(HEAVY_BUILD)].flatMap((match): HeavyBuild[] => {
    const end = match.index + match[0].length;
    const rest = segmentAfter(code, end);
    const { cargo, gradle } = match.groups ?? {};
    if (gradle && GRADLE_WITHOUT_COMPILE.test(rest)) return [];
    return [
      {
        tool: cargo ? "cargo" : gradle ? "gradle" : "apple",
        arguments: (cargo ?? "") + rest,
        inlineJobs: inlineCargoJobs(match[0], code.slice(0, match.index)),
        directory: directoryAt(command, code, match.index, cwd),
        backgroundBranch: [...code.slice(0, end).matchAll(BACKGROUND_OPERATOR)].length,
      },
    ];
  });
}

export function isHeavyBuild(command: string): boolean {
  return heavyBuilds(command, "/").length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function commandTimeout(current: unknown): number {
  return typeof current === "number" && current > BUILD_TURN_COMMAND_TIMEOUT_MS ? current : BUILD_TURN_COMMAND_TIMEOUT_MS;
}

export interface BuildTurnMachine extends JobsSources {
  budget: number;
}

const thisMachine = (): BuildTurnMachine => ({
  budget: availableParallelism(),
  environmentJobs: process.env.CARGO_BUILD_JOBS,
  configuredJobs: configuredCargoJobs,
});

export async function buildTurnOutput(payload: unknown, machine: BuildTurnMachine = thisMachine()): Promise<object | null> {
  if (!isPlainObject(payload) || payload.tool_name !== "Bash") return null;
  const input = payload.tool_input;
  if (!isPlainObject(input) || typeof input.command !== "string") return null;
  const builds = heavyBuilds(input.command, typeof payload.cwd === "string" ? payload.cwd : process.cwd());
  if (builds.length === 0) return null;
  const prefix = buildTurnPrefix(await buildCost(builds, machine.budget, machine), builds.length > 1);

  if (payload.permission_mode === "auto") {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `${RESEND_WITH}\n\n${prefix}`,
      },
    };
  }

  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      updatedInput: { ...input, command: prefix + input.command, timeout: commandTimeout(input.timeout) },
    },
  };
}

export async function execute(): Promise<void> {
  const output = await Bun.stdin
    .text()
    .then((text) => buildTurnOutput(JSON.parse(text)))
    .catch(() => null);
  if (output !== null) process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exit(0);
}
