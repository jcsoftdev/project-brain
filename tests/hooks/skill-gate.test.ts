import { describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSkillGateContext, type SkillGateContext, skillGateOutput } from "../../src/hooks/skill-gate.js";
import { installedHookCommand, removeSkillGateHooks, upsertSkillGateHooks, upsertStyleGuardHooks } from "../../src/hooks/claude-settings.js";

const INSTALLED = ["brain-style", "work-unit-commits", "gentle-ai-review"];

function fakeContext(numstat: string | null = "") {
  const loaded = new Set<string>();
  const gitCalls: Array<{ cwd: string; args: string[] }> = [];
  const ctx: SkillGateContext = {
    isLoaded: async (session, agent, skill) => loaded.has(`${session}/${agent}/${skill}`),
    markLoaded: async (session, agent, skill) => {
      loaded.add(`${session}/${agent}/${skill}`);
    },
    isInstalled: async (skill) => INSTALLED.includes(skill),
    canLoadSkills: async (call) => call.agentType !== "jd-fix-agent",
    git: async (cwd, args) => {
      gitCalls.push({ cwd, args });
      return numstat;
    },
  };
  return { ctx, gitCalls };
}

const call = (tool_name: string, tool_input: Record<string, unknown>, agent_id?: string) => ({
  session_id: "s1",
  cwd: "/repo",
  tool_name,
  tool_input,
  ...(agent_id ? { agent_id } : {}),
});

const reasonOf = (output: any): string => output.hookSpecificOutput.permissionDecisionReason;

describe("skill-gate", () => {
  it("denies a code edit until this agent loads brain-style, then lets it through", async () => {
    const { ctx } = fakeContext();
    const edit = call("Edit", { file_path: "/repo/src/a.ts" });
    const denied: any = await skillGateOutput(edit, ctx);
    expect(denied.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(reasonOf(denied)).toContain('skill "brain-style"');

    expect(await skillGateOutput(call("Skill", { skill: "brain-style" }), ctx)).toBeNull();
    expect(await skillGateOutput(edit, ctx)).toBeNull();
    expect(await skillGateOutput(call("Write", { file_path: "/repo/src/b.py" }, "agent-7"), ctx)).not.toBeNull();
  });

  it("leaves prose and data files alone", async () => {
    const { ctx } = fakeContext();
    expect(await skillGateOutput(call("Write", { file_path: "/repo/README.md" }), ctx)).toBeNull();
    expect(await skillGateOutput(call("Edit", { file_path: "/repo/package.json" }), ctx)).toBeNull();
    expect(await skillGateOutput(call("Edit", { file_path: "/repo/theme.css" }), ctx)).toBeNull();
  });

  it("asks for work-unit-commits only when the commit is over 400 changed lines", async () => {
    const big = fakeContext("300\t101\tsrc/a.ts\n-\t-\tlogo.png\n");
    const commit = call("Bash", { command: "git -C sub commit -m 'feat: x'" });
    expect(reasonOf(await skillGateOutput(commit, big.ctx))).toContain("work-unit-commits");
    expect(big.gitCalls).toEqual([{ cwd: "/repo/sub", args: ["diff", "--cached", "--numstat", "--no-ext-diff"] }]);

    const small = fakeContext("300\t100\tsrc/a.ts\n");
    expect(await skillGateOutput(commit, small.ctx)).toBeNull();

    const all = fakeContext("500\t0\tsrc/a.ts\n");
    await skillGateOutput(call("Bash", { command: "git commit -am x" }), all.ctx);
    expect(all.gitCalls[0]?.args[1]).toBe("HEAD");
    expect(await skillGateOutput(call("Bash", { command: "git status" }), all.ctx)).toBeNull();
    expect(await skillGateOutput(call("Bash", { command: "git commit -m x src/a.ts" }), all.ctx)).toBeNull();
  });

  it("asks for a review skill before a review delegation, and a plugin-namespaced load counts", async () => {
    const { ctx } = fakeContext();
    const review = call("Agent", { description: "opus: review caja split", prompt: "x" });
    expect(reasonOf(await skillGateOutput(review, ctx))).toContain('requires the gentle-ai-review skill');
    for (const description of ["sonnet: build caja split", "haiku: verify port is free", "sonnet: review-free refactor"]) {
      expect(await skillGateOutput(call("Agent", { description, prompt: "x" }), ctx)).toBeNull();
    }
    expect(await skillGateOutput(call("Task", { description: "x", subagent_type: "review-risk" }), ctx)).not.toBeNull();

    await skillGateOutput(call("Skill", { skill: "code-review:code-review" }), ctx);
    expect(await skillGateOutput(review, ctx)).toBeNull();
  });

  it("never asks for a skill that is not installed, and fails open on a malformed payload", async () => {
    const { ctx } = fakeContext();
    const none: SkillGateContext = { ...ctx, isInstalled: async () => false };
    expect(await skillGateOutput(call("Edit", { file_path: "/repo/a.ts" }), none)).toBeNull();
    expect(await skillGateOutput(null, ctx)).toBeNull();
    expect(await skillGateOutput({ tool_name: "Edit", tool_input: { file_path: "/a.ts" } }, ctx)).toBeNull();
    const broken: SkillGateContext = { ...ctx, isLoaded: async () => Promise.reject(new Error("disk")) };
    expect(await skillGateOutput(call("Edit", { file_path: "/repo/a.ts" }), broken)).toBeNull();
  });

  it("never gates an agent whose definition leaves out the Skill tool", async () => {
    const { ctx } = fakeContext();
    const edit = { ...call("Edit", { file_path: "/repo/src/a.ts" }, "agent-9"), agent_type: "jd-fix-agent" };
    expect(await skillGateOutput(edit, ctx)).toBeNull();
  });

  it("reads an agent's tools from its definition, or from the sub-agent's meta file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "skill-gate-agents-"));
    try {
      const home = join(dir, "home");
      await mkdir(join(home, ".claude", "agents"), { recursive: true });
      await writeFile(join(home, ".claude", "agents", "fixer.md"), "---\nname: fixer\ntools: Read, Edit, Bash\n---\nbody");
      await writeFile(join(home, ".claude", "agents", "open.md"), "---\nname: open\n---\nbody");
      await writeFile(join(home, ".claude", "agents", "all.md"), "---\nname: all\ntools: []\n---\nbody");
      await writeFile(join(home, ".claude", "agents", "listed.md"), "---\nname: listed\ntools: [Read, Skill]\n---\nbody");
      await writeFile(join(home, ".claude", "agents", "barred.md"), "---\nname: barred\ndisallowedTools: Skill\n---\nbody");
      await mkdir(join(dir, "proj", "s1", "subagents"), { recursive: true });
      await writeFile(join(dir, "proj", "s1", "subagents", "agent-a1.meta.json"), JSON.stringify({ agentType: "fixer" }));
      const ctx = readSkillGateContext(join(dir, "data"), home);
      const base = { sessionId: "s1", agentId: "a1", tool: "Edit", input: {}, cwd: dir, transcriptPath: join(dir, "proj", "s1.jsonl") };
      expect(await ctx.canLoadSkills({ ...base, agentType: "" })).toBe(false);
      expect(await ctx.canLoadSkills({ ...base, agentType: "open" })).toBe(true);
      expect(await ctx.canLoadSkills({ ...base, agentType: "general-purpose" })).toBe(true);
      expect(await ctx.canLoadSkills({ ...base, agentType: "all" })).toBe(true);
      expect(await ctx.canLoadSkills({ ...base, agentType: "listed" })).toBe(true);
      expect(await ctx.canLoadSkills({ ...base, agentType: "barred" })).toBe(false);
      expect(await ctx.canLoadSkills({ ...base, agentType: "code-modernization:scaffolder" })).toBe(false);
      expect(await ctx.canLoadSkills({ ...base, agentType: "unknown-agent" })).toBe(false);
      expect(await ctx.canLoadSkills({ ...base, agentId: "main", agentType: "fixer" })).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps loads per session and agent on disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "skill-gate-"));
    try {
      await mkdir(join(dir, "home", ".claude", "skills", "brain-style"), { recursive: true });
      await writeFile(join(dir, "home", ".claude", "skills", "brain-style", "SKILL.md"), "x");
      const ctx = readSkillGateContext(join(dir, "data"), join(dir, "home"));
      expect(await ctx.isInstalled("brain-style")).toBe(true);
      expect(await ctx.isInstalled("work-unit-commits")).toBe(false);
      await ctx.markLoaded("s/1", "main", "brain-style");
      expect(await ctx.isLoaded("s/1", "main", "brain-style")).toBe(true);
      expect(await ctx.isLoaded("s/1", "agent-2", "brain-style")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("skill-gate settings", () => {
  const groups = (settings: any) => settings.hooks?.PreToolUse ?? [];

  it("registers the gate on skills, edits and spawns, and on git commands only for Bash", () => {
    const [tools, bash] = groups(upsertSkillGateHooks(null));
    expect(tools.matcher).toBe("Skill|Edit|Write|MultiEdit|Task|Agent");
    expect(bash).toMatchObject({ matcher: "Bash", hooks: [{ command: installedHookCommand("project-brain skill-gate"), if: "Bash(git *)" }] });
  });

  it("is idempotent, and removal keeps sibling guards", () => {
    const once = upsertSkillGateHooks(upsertStyleGuardHooks({ permissions: { allow: [] } }));
    expect(upsertSkillGateHooks(once)).toEqual(once);
    const removed: any = removeSkillGateHooks(once);
    expect(groups(removed).map((g: any) => g.hooks[0].command)).toEqual([installedHookCommand("project-brain style-guard")]);
    expect(removed.permissions).toEqual({ allow: [] });
  });
});
