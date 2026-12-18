export const BUILD_TURN_PREFIX = "project-brain build-turn --pid $$; ";

const COMMAND_START = String.raw`(?:^|[;&|({\n]|\$\()\s*(?:env\s+)?(?:\w+=\S*\s+)*`;
const HEAVY_TOOL =
  String.raw`(?:cargo\s+(?:\+\S+\s+)?(?:build|b|test|t|check|c|clippy|run|r|bench|nextest|doc|install)\b` +
  String.raw`|(?:\S*\/)?gradlew\b|gradle\b|xcodebuild\b|swift\s+(?:build|test)\b)`;
const HEAVY_BUILD = new RegExp(COMMAND_START + HEAVY_TOOL);

const RESEND_WITH =
  "Auto mode refuses a command a hook rewrites. This one is a heavy build, and heavy builds take turns across " +
  "every session on this machine so they never oversubscribe its cores. Send the same command again, starting " +
  "with this prefix verbatim (it waits for the turn, then runs your command unchanged):";

export function isHeavyBuild(command: string): boolean {
  return !command.includes("project-brain build-turn") && HEAVY_BUILD.test(command);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
      updatedInput: { ...input, command: BUILD_TURN_PREFIX + input.command },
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
