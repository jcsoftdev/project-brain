import { join } from "node:path";
import { homedir } from "node:os";
import { writeSection } from "../rules/section-marker.js";
import { readWrittenRoutingVersion, writeRoutingSection } from "./routing-section.js";
import { DEFAULT_HOST_MODELS } from "../constants.js";
import type { AIToolRegistrar, RoutingDescriptor } from "./types.js";
import { resolveBinary } from "../env/resolve-binary.js";
import { launchCommand } from "./json-config.js";

/**
 * The argv for `codex mcp add`. Extracted from the spawn call so the launch
 * command after `--` is assertable without spawning the real CLI.
 */
export function buildCodexAddArgv(
  codexBin: string,
  serverPath: string
): string[] {
  const { command, args } = launchCommand(serverPath);
  return [codexBin, "mcp", "add", "project-brain", "--", command, ...args];
}

export class CodexRegistrar implements AIToolRegistrar {
  name = "Codex";
  private baseDir: string;

  constructor(baseDir?: string) {
    this.baseDir = baseDir ?? join(homedir(), ".codex");
  }

  async isInstalled(): Promise<boolean> {
    return (await resolveBinary("codex")) !== null;
  }

  async register(serverPath: string): Promise<void> {
    try {
      // Resolved path, not the bare name — see the note in claude.ts.
      const codexBin = (await resolveBinary("codex")) ?? "codex";
      const proc = Bun.spawn(buildCodexAddArgv(codexBin, serverPath), {
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = await proc.exited;
      if (exitCode !== 0) {
        const stderr = await new Response(proc.stderr).text();
        console.warn(`[Codex] CLI registration failed: ${stderr.trim()}`);
      }
    } catch (e: any) {
      console.warn(`[Codex] CLI not available: ${e.message}`);
    }
  }

  mcpTomlConfigPath(): string {
    return join(this.baseDir, "config.toml");
  }

  rulesFilePath(): string {
    return join(this.baseDir, "instructions.md");
  }

  async writeRules(rulesContent: string): Promise<void> {
    await writeSection(this.rulesFilePath(), rulesContent);
  }

  routing: RoutingDescriptor = {
    hostKey: "codex",
    mechanism: "agent-definition",
    howToApply:
      "set `model` and `model_reasoning_effort` in the agent's TOML under `~/.codex/agents/`, " +
      "set `[agents]` defaults in `~/.codex/config.toml`, or name the model in the spawn request. " +
      "Without any of them, a sub-agent inherits the parent's model and effort. " +
      "`gpt-6-luna` is the exception to starting low: Codex's docs start it at `high` effort. " +
      "Raise effort before switching to a deeper model.",
    labelField: null,
    models: DEFAULT_HOST_MODELS.codex!,
  };

  async writtenRoutingVersion(): Promise<number | null> {
    return readWrittenRoutingVersion(join(this.baseDir, "instructions.md"));
  }

  async writeModelRouting(content: string): Promise<void> {
    await writeRoutingSection(join(this.baseDir, "instructions.md"), content);
  }
}
