import type { HostRoutingModels } from "../constants.js";

/**
 * How a host lets a caller choose a sub-agent's model.
 *
 * `per-spawn` — the model is an argument of the delegation call itself.
 * `agent-definition` — the model lives in an agent file, fixed before any call.
 *
 * The distinction is the whole reason this descriptor exists: guidance written
 * for one mechanism is unfollowable on the other.
 */
export interface RoutingDescriptor {
  /** Key into the per-host model maps and the user config (e.g. "claude"). */
  hostKey: string;
  mechanism: "per-spawn" | "agent-definition";
  /** Host-specific sentence: exactly how to apply a tier here. */
  howToApply: string;
  /**
   * The user-visible field naming a RUNNING sub-agent, so the chosen model can
   * be prefixed into it. `null` where the host only names agent definitions —
   * a per-call prefix has nowhere to go, and the label rule is dropped.
   */
  labelField: string | null;
  /** Built-in tier→model defaults for this host; `null` where none is verifiable. */
  models: HostRoutingModels;
}

export interface McpConfigTarget {
  path: string;
  containerKey: string;
  rejectedKeys?: readonly string[];
}

/** Strategy interface for registering project-brain in an AI tool. */
export interface AIToolRegistrar {
  /** Display name for CLI output (e.g. "Claude Code"). */
  name: string;

  /**
   * Present when this host can carry model-routing guidance. Its presence IS
   * the eligibility test — VS Code and Zed write no rules file, so they have
   * nowhere to put a section and leave this undefined.
   */
  routing?: RoutingDescriptor;

  /** Check if this AI tool is installed on the system. */
  isInstalled(): Promise<boolean>;

  /** Register project-brain MCP server in this tool's config. */
  register(serverPath: string): Promise<void>;

  /** Write global rules to this tool's instruction file. */
  writeRules(rulesContent: string): Promise<void>;

  /**
   * The JSON file and container key holding this host's MCP server map, so an
   * unattended repair pass can find an entry it did not write.
   *
   * Undefined where the config is not a JSON map we own — Codex is registered
   * by spawning `codex mcp add` against its TOML, which only that CLI can
   * safely rewrite.
   *
   * Must agree with where `register()` writes; a drift here makes the repair
   * silently no-op, which is the one failure mode the user cannot see.
   */
  mcpConfigTarget?(): McpConfigTarget;

  /**
   * Path of the rules file `writeRules` writes into, for the setup unit that
   * has to remove our section again.
   *
   * Optional for `mcpConfigTarget`'s reason: a host that writes no rules file
   * (VS Code, Zed) has nothing to point at, and a `removeSection` with no path
   * is correctly a no-op rather than an error.
   */
  rulesFilePath?(): string;

  /**
   * Path to this host's TOML config, for hosts whose server map is not JSON.
   * Repaired by targeted text edit rather than parse-and-reserialise, which
   * would drop the user's comments and reorder their tables.
   */
  mcpTomlConfigPath?(): string;

  /**
   * The content version of the model-routing section already written, or null
   * when there is none.
   *
   * Replaces the old boolean `hasModelRouting()`, which conflated "already
   * there" with "already current" — so an improved section never reached a
   * user who had accepted an earlier one.
   *
   * Required on any registrar that declares `routing`.
   */
  writtenRoutingVersion?(): Promise<number | null>;

  /**
   * Directory of the on-demand skill that holds the full routing guidance, for
   * hosts that load skills by description. When absent the whole section stays
   * inline in the rules file.
   */
  routingSkillDir?(): string;

  /** Write the model-routing section. Required on any registrar with `routing`. */
  writeModelRouting?(content: string): Promise<void>;
}

/** Returns all known registrar implementations. */
export async function getRegistrars(): Promise<AIToolRegistrar[]> {
  const { ClaudeRegistrar } = await import("./claude.js");
  const { CodexRegistrar } = await import("./codex.js");
  const { GeminiRegistrar } = await import("./gemini.js");
  const { CursorRegistrar } = await import("./cursor.js");
  const { WindsurfRegistrar } = await import("./windsurf.js");
  const { ZedRegistrar } = await import("./zed.js");
  const { VSCodeRegistrar } = await import("./vscode.js");
  const { OpencodeRegistrar } = await import("./opencode.js");

  return [
    new ClaudeRegistrar(),
    new CodexRegistrar(),
    new GeminiRegistrar(),
    new CursorRegistrar(),
    new WindsurfRegistrar(),
    new ZedRegistrar(),
    new VSCodeRegistrar(),
    new OpencodeRegistrar(),
  ];
}
