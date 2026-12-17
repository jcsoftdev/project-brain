import { describe, it, expect } from "bun:test";
import { getModelRoutingSection, getModelRoutingPointer } from "../../src/rules/model-routing.js";
import { getRegistrars } from "../../src/registrars/types.js";
import { ROUTING_CONTENT_VERSION, MODEL_ROUTING } from "../../src/constants.js";
import { mergeRoutingConfig, ROUTING_CONFIG_PATH } from "../../src/rules/model-routing-config.js";

const registrars = await getRegistrars();
const eligible = registrars.filter((r) => r.routing);

describe("registrar routing descriptors", () => {
  it("marks exactly the six hosts that write a rules file as eligible", () => {
    expect(eligible.map((r) => r.name).sort()).toEqual(
      ["Claude Code", "Codex", "Cursor", "Gemini CLI", "Windsurf", "Opencode"].sort()
    );
  });

  it("says where each host chooses the model, and how", () => {
    for (const r of eligible) {
      expect(["per-spawn", "agent-definition"]).toContain(r.routing!.mechanism);
      expect(r.routing!.howToApply.length).toBeGreaterThan(0);
    }
  });

  it("names a per-call label field only where one actually exists", () => {
    // Claude Code is the only host with a per-call label: the Agent tool's
    // `description`. Everywhere else the visible name belongs to the agent
    // DEFINITION, so a per-call model prefix has nowhere to go.
    const withLabel = eligible.filter((r) => r.routing!.labelField !== null);
    expect(withLabel.map((r) => r.name)).toEqual(["Claude Code"]);
  });
});

describe("getModelRoutingSection", () => {
  const resolved = mergeRoutingConfig(null);

  it("renders one section per eligible host with no placeholders left", async () => {
    for (const r of eligible) {
      const content = await getModelRoutingSection(r, resolved);
      expect(content).not.toMatch(/\{\{\w+\}\}/);
      expect(content).toContain("Model routing for delegated agents");
    }
  });

  it("embeds the content version so a stale section can be detected", async () => {
    const content = await getModelRoutingSection(registrars[0]!, resolved);
    expect(content).toContain(`model-routing-version: ${ROUTING_CONTENT_VERSION}`);
  });

  it("never tells a non-Claude host to pass Claude's model param", async () => {
    for (const r of eligible) {
      if (r.name === "Claude Code") continue;
      const content = await getModelRoutingSection(r, resolved);
      expect(content).not.toContain("Agent tool");
      expect(content).not.toMatch(/`model` param/);
    }
  });

  it("names concrete models where the host has them", async () => {
    const claude = eligible.find((r) => r.name === "Claude Code")!;
    const content = await getModelRoutingSection(claude, resolved);
    expect(content).toContain("haiku");
    expect(content).toContain("opus");
  });

  it("points at the user config instead of guessing where it has no names", async () => {
    const opencode = eligible.find((r) => r.name === "Opencode")!;
    const content = await getModelRoutingSection(opencode, resolved);
    expect(content).toContain("model-routing.json");
  });

  it("renders the label rule only where a per-call label field exists", async () => {
    for (const r of eligible) {
      const content = await getModelRoutingSection(r, resolved);
      const hasRule = content.includes("haiku: locate auth handler");
      expect(hasRule).toBe(r.routing!.labelField !== null);
    }
  });

  it("carries the guidance the table cannot express", async () => {
    const content = await getModelRoutingSection(registrars[0]!, mergeRoutingConfig(null));
    for (const heading of [
      "When NOT to delegate",
      "Escalate",
      "finished work, once",
      "different reader",
      "second axis",
      "parallel",
    ]) {
      expect(content.toLowerCase()).toContain(heading.toLowerCase());
    }
  });

  it("prices the tiers at today's ratios, not the stale 1x/2x/4x multipliers", async () => {
    const content = await getModelRoutingSection(registrars[0]!, mergeRoutingConfig(null));
    expect(content).toContain("about 20×");
    expect(content).toContain("2× Opus");
    expect(content).not.toContain("Fable 5.1");
    expect(content).not.toContain("balanced ≈ 2×");
    expect(content).not.toContain("deep ≈ 4×");
  });

  it("documents the advisor launch recipe only for Claude Code", async () => {
    for (const r of eligible) {
      const content = await getModelRoutingSection(r, mergeRoutingConfig(null));
      const hasAdvisor = content.includes("--advisor");
      expect(hasAdvisor).toBe(r.routing!.hostKey === "claude");
    }
  });

  it("states the advisor's cost and the env var's limits", async () => {
    const claude = eligible.find((r) => r.name === "Claude Code")!;
    const content = await getModelRoutingSection(claude, mergeRoutingConfig(null));
    expect(content).toContain("CLAUDE_CODE_SUBAGENT_MODEL=haiku claude --model sonnet --advisor opus");
    expect(content).toContain("not a free second opinion");
    expect(content).toContain("Explore and Plan");
    expect(content).toContain("still win");
  });

  it("forbids delegating a wait and splitting work by role, on every host", async () => {
    for (const r of eligible) {
      const content = await getModelRoutingSection(r, mergeRoutingConfig(null));
      expect(content).toContain("Never delegate waiting");
      expect(content).toContain("Split by context, never by role");
    }
  });

  it("explains Claude Code's agent definition knobs only for Claude Code", async () => {
    for (const r of eligible) {
      const content = await getModelRoutingSection(r, mergeRoutingConfig(null));
      const isClaude = r.routing!.hostKey === "claude";
      expect(content.includes("omitClaudeMd")).toBe(isClaude);
      expect(content.includes("general-purpose")).toBe(isClaude);
      expect(content.includes("Haiku 5.5 bills input")).toBe(isClaude);
    }
  });

  it("tells Codex every place it can set a sub-agent's model", async () => {
    const codex = eligible.find((r) => r.routing!.hostKey === "codex")!;
    const content = await getModelRoutingSection(codex, mergeRoutingConfig(null));
    expect(content).toContain("[agents]");
    expect(content).toContain("spawn request");
    expect(content).not.toContain("multi_agent_v2");
    expect(content).not.toContain("cannot override");
  });

  it("names Claude Code's model above deep only as an escalation", async () => {
    const claude = eligible.find((r) => r.name === "Claude Code")!;
    const content = await getModelRoutingSection(claude, mergeRoutingConfig(null));
    expect(content).toContain("`fable`");
    for (const r of eligible.filter((r) => r.name !== "Claude Code")) {
      expect(await getModelRoutingSection(r, mergeRoutingConfig(null))).not.toContain("`fable`");
    }
  });

  it("reflects user overrides rather than the built-in table", async () => {
    const claude = eligible.find((r) => r.name === "Claude Code")!;
    const overridden = mergeRoutingConfig({
      models: { claude: { deep: "fable" } },
      rules: [{ task: "Write a migration", tier: "deep", why: "irreversible" }],
    });
    const content = await getModelRoutingSection(claude, overridden);

    expect(content).toContain("fable");
    expect(content).toContain("Write a migration");
    expect(content).not.toContain("| opus |");
  });

  it("keeps every built-in rule in the rendered table", async () => {
    const content = await getModelRoutingSection(registrars[0]!, mergeRoutingConfig(null));
    for (const rule of MODEL_ROUTING) expect(content).toContain(rule.task);
  });
});

describe("the optional overrides file", () => {
  const claude = eligible.find((r) => r.name === "Claude Code")!;

  it("tells the agent the overrides are already applied, so a missing file is never read", async () => {
    const pointer = await getModelRoutingPointer(claude);
    expect(pointer).toContain(ROUTING_CONFIG_PATH);
    expect(pointer).toContain("do not read the file before delegating");
  });

  it("says in the full guidance that the file may not exist and setup applies it", async () => {
    const content = await getModelRoutingSection(claude, mergeRoutingConfig(null));
    expect(content).toContain("nothing to read");
    expect(content).toContain("does not exist");
    expect(content).toContain("`project-brain setup` applies it");
  });
});
