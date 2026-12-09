import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DATA_DIR } from "../constants.js";
import { BUILT_IN_AGENTS_WITH_SKILL, definitionAllowsSkill, exceedsWorkUnit, isCodeEdit, isReviewDelegation, REQUIREMENTS, type Requirement, skillName } from "../skill-gate/rules.js";
import { MAIN_AGENT } from "../style-guard/payload.js";
import { parseGitCommit, runGit } from "./commit-check.js";

export interface SkillGateContext {
  isLoaded(sessionId: string, agentId: string, skill: string): Promise<boolean>;
  markLoaded(sessionId: string, agentId: string, skill: string): Promise<void>;
  isInstalled(skill: string): Promise<boolean>;
  canLoadSkills(call: GateCall): Promise<boolean>;
  git(cwd: string, args: string[]): Promise<string | null>;
}

export interface GateCall {
  sessionId: string;
  agentId: string;
  agentType: string;
  transcriptPath: string;
  tool: string;
  input: Record<string, unknown>;
  cwd: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function parseCall(payload: unknown): GateCall | null {
  if (!isRecord(payload) || !isRecord(payload.tool_input)) return null;
  const sessionId = text(payload.session_id);
  const tool = text(payload.tool_name);
  if (sessionId === "" || tool === "") return null;
  return {
    sessionId,
    agentId: text(payload.agent_id) || MAIN_AGENT,
    agentType: text(payload.agent_type),
    transcriptPath: text(payload.transcript_path),
    tool,
    input: payload.tool_input,
    cwd: text(payload.cwd) || process.cwd(),
  };
}

async function commitRequirement(call: GateCall, ctx: SkillGateContext): Promise<Requirement | null> {
  const commit = parseGitCommit(text(call.input.command));
  if (!commit || commit.pathspec) return null;
  const against = commit.all ? "HEAD" : "--cached";
  const dirs = commit.dirs.map((dir) => dir.replace(/^~(?=\/|$)/, homedir()));
  const numstat = await ctx.git(resolve(call.cwd, ...dirs), ["diff", against, "--numstat", "--no-ext-diff"]);
  return numstat !== null && exceedsWorkUnit(numstat) ? REQUIREMENTS.commit : null;
}

async function requirementFor(call: GateCall, ctx: SkillGateContext): Promise<Requirement | null> {
  switch (call.tool) {
    case "Edit":
    case "Write":
    case "MultiEdit":
      return isCodeEdit(text(call.input.file_path)) ? REQUIREMENTS.code : null;
    case "Task":
    case "Agent":
      return isReviewDelegation(text(call.input.description), text(call.input.subagent_type)) ? REQUIREMENTS.review : null;
    case "Bash":
      return commitRequirement(call, ctx);
    default:
      return null;
  }
}

const deny = (requirement: Requirement, installed: string[]) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason:
      `project-brain skill-gate: ${requirement.because} requires the ${installed.join(" or ")} skill, and this agent has not loaded it. ` +
      `Call the Skill tool with skill "${installed[0]}", follow it, then send this same call again.`,
  },
});

async function unmetRequirement(call: GateCall, requirement: Requirement, ctx: SkillGateContext) {
  const installed = (
    await Promise.all(requirement.skills.map(async (skill) => ((await ctx.isInstalled(skill)) ? skill : null)))
  ).filter((skill): skill is string => skill !== null);
  if (installed.length === 0) return null;
  const loaded = await Promise.all(requirement.skills.map((skill) => ctx.isLoaded(call.sessionId, call.agentId, skill)));
  return loaded.includes(true) ? null : deny(requirement, installed);
}

export async function skillGateOutput(payload: unknown, ctx: SkillGateContext): Promise<object | null> {
  try {
    const call = parseCall(payload);
    if (!call) return null;
    if (call.tool === "Skill") {
      const invoked = text(call.input.skill);
      if (invoked !== "") await ctx.markLoaded(call.sessionId, call.agentId, skillName(invoked));
      return null;
    }
    const requirement = await requirementFor(call, ctx);
    if (!requirement || !(await ctx.canLoadSkills(call))) return null;
    return await unmetRequirement(call, requirement, ctx);
  } catch {
    return null;
  }
}

const safe = (part: string) => part.replace(/[^\w-]/g, "_");

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false
  );

async function agentTypeFromMeta(call: GateCall): Promise<string> {
  if (call.transcriptPath === "") return "";
  const meta = join(dirname(call.transcriptPath), call.sessionId, "subagents", `agent-${call.agentId}.meta.json`);
  const parsed: unknown = JSON.parse((await readFile(meta, "utf8").catch(() => null)) ?? "null");
  return isRecord(parsed) ? text(parsed.agentType) : "";
}

export function readSkillGateContext(dataDir: string = DATA_DIR, home: string = homedir()): SkillGateContext {
  const marker = (sessionId: string, agentId: string, skill: string) =>
    join(dataDir, "skill-gate", safe(sessionId), safe(agentId), safe(skill));
  return {
    isLoaded: (sessionId, agentId, skill) => exists(marker(sessionId, agentId, skill)),
    markLoaded: async (sessionId, agentId, skill) => {
      const path = marker(sessionId, agentId, skill);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, "");
    },
    isInstalled: (skill) => exists(join(home, ".claude", "skills", skill, "SKILL.md")),
    canLoadSkills: async (call) => {
      if (call.agentId === MAIN_AGENT) return true;
      const type = call.agentType || (await agentTypeFromMeta(call));
      if (BUILT_IN_AGENTS_WITH_SKILL.has(type)) return true;
      if (type === "" || type.includes(":")) return false;
      const definitions = [join(call.cwd, ".claude", "agents", `${type}.md`), join(home, ".claude", "agents", `${type}.md`)];
      for (const path of definitions) {
        const definition = await readFile(path, "utf8").catch(() => null);
        if (definition !== null) return definitionAllowsSkill(definition);
      }
      return false;
    },
    git: runGit,
  };
}

export async function execute(): Promise<void> {
  try {
    const output = await skillGateOutput(JSON.parse(await Bun.stdin.text()), readSkillGateContext());
    if (output !== null) process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {
    process.exit(0);
  }
  process.exit(0);
}
