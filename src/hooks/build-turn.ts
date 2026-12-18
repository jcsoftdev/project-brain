export const BUILD_TURN_PREFIX = "project-brain build-turn --pid $$; ";
export const BUILD_TURN_ALLOW_RULE = "Bash(project-brain build-turn:*)";
export const BUILD_TURN_COMMAND_TIMEOUT_MS = 600_000;

const COMMAND_START = String.raw`(?:^|[;&|({\n]|\$\()\s*`;
const ENV_ASSIGNMENTS = String.raw`(?:env\s+)?(?:\w+=\S*\s+)*`;
const WRAPPERS = String.raw`(?:(?:timeout|nice|time|command|exec|caffeinate)\s+(?:-\S+\s+)*(?:\d\S*\s+)?)*`;
const CARGO_FLAGS = String.raw`(?:\+\S+\s+)?(?:-\S+\s+(?:[^-\s]\S*\s+)?)*`;
const CARGO_COMPILE = String.raw`cargo\s+${CARGO_FLAGS}(?:build|b|test|t|check|c|clippy|bench|nextest|doc|install|llvm-cov)\b`;
const GRADLE = String.raw`(?:\S*\/)?gradlew\b|gradle\b`;
const APPLE = String.raw`xcodebuild\b|swift\s+(?:build|test)\b`;
const HEAVY_BUILD = new RegExp(
  `${COMMAND_START}${ENV_ASSIGNMENTS}${WRAPPERS}${ENV_ASSIGNMENTS}(?:(?<cargo>${CARGO_COMPILE})|(?<gradle>${GRADLE})|(?<apple>${APPLE}))`,
  "g",
);
const GRADLE_WITHOUT_COMPILE = /(?:\bbootRun\b|(?:^|\s|:)run\b|--continuous\b|\s-t\b|--stop\b|--version\b|--status\b)/;
const SEGMENT_END = /[;&|\n)]/;

const HERE_DOC = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\s|$)/g;
const SINGLE_QUOTED = /'[^']*'/g;
const DOUBLE_QUOTED = /"(?:\\.|[^"\\])*"/g;

const RESEND_WITH =
  "Auto mode refuses a command a hook rewrites. This one is a heavy build, and heavy builds take turns across " +
  "every session on this machine so they never oversubscribe its cores. Send the same command again, starting " +
  `with this prefix verbatim, and with a timeout of ${BUILD_TURN_COMMAND_TIMEOUT_MS} ms (it waits for the turn, then runs your command unchanged):`;

function withoutQuotedText(command: string): string {
  return command.replace(HERE_DOC, "").replace(SINGLE_QUOTED, "''").replace(DOUBLE_QUOTED, '""');
}

function segmentAfter(command: string, from: number): string {
  const rest = command.slice(from);
  const end = rest.search(SEGMENT_END);
  return end === -1 ? rest : rest.slice(0, end);
}

export function isHeavyBuild(command: string): boolean {
  if (command.includes("project-brain build-turn")) return false;
  const code = withoutQuotedText(command);
  for (const match of code.matchAll(HEAVY_BUILD)) {
    if (!match.groups?.gradle) return true;
    if (!GRADLE_WITHOUT_COMPILE.test(segmentAfter(code, (match.index ?? 0) + match[0].length))) return true;
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function commandTimeout(current: unknown): number {
  return typeof current === "number" && current > BUILD_TURN_COMMAND_TIMEOUT_MS ? current : BUILD_TURN_COMMAND_TIMEOUT_MS;
}

export function buildTurnOutput(payload: unknown): object | null {
  if (!isPlainObject(payload) || payload.tool_name !== "Bash") return null;
  const input = payload.tool_input;
  if (!isPlainObject(input) || typeof input.command !== "string" || !isHeavyBuild(input.command)) return null;

  if (payload.permission_mode === "auto") {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `${RESEND_WITH}\n\n${BUILD_TURN_PREFIX}`,
      },
    };
  }

  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      updatedInput: { ...input, command: BUILD_TURN_PREFIX + input.command, timeout: commandTimeout(input.timeout) },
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
