import { beforeAll, describe, expect, it, mock } from "bun:test";
import { join } from "node:path";

type Definition = { found: false } | { found: true; model?: string };
type SpawnFacts = { subagentType: string; model?: string; parentModel: string; fork: boolean };

interface AgentsModule {
  modelAlias(model: string): string;
  frontmatterModel(text: string): string | undefined;
  predictedModel(e: SpawnFacts, definition: Definition, subagentDefault: string): string | undefined;
  taggedDescription(description: string, model: string | undefined): string;
}

const HOOKS = join(import.meta.dir, "../../templates/claude-tui/activity-pane/hooks");

let agents: AgentsModule;
beforeAll(async () => {
  mock.module("claude-code", () => ({ atom: (_ref: unknown, initial: unknown) => ({ initial }), read: async () => undefined, update: async () => undefined }));
  mock.module("react/jsx-dev-runtime", () => ({ jsxDEV: () => null, Fragment: "fragment" }));
  agents = (await import(join(HOOKS, "feat-agents.tsx"))) as AgentsModule;
});

const spawn = (extra: Partial<SpawnFacts> = {}): SpawnFacts => ({ subagentType: "general-purpose", parentModel: "claude-opus-5-5", fork: false, ...extra });
const none: Definition = { found: false };

describe("activity pane model tag", () => {
  it.each([
    ["the call's model wins", spawn({ model: "haiku" }), { found: true, model: "sonnet" } as Definition, "sonnet", "haiku"],
    ["inherit on the call is the parent's", spawn({ model: "inherit" }), none, "", "claude-opus-5-5"],
    ["a fork always runs on the parent's", spawn({ fork: true, model: "haiku" }), none, "", "claude-opus-5-5"],
    ["the definition's model beats the session default", spawn({ subagentType: "reviewer" }), { found: true, model: "sonnet" } as Definition, "haiku", "sonnet"],
    ["a definition set to inherit is the parent's", spawn({ subagentType: "reviewer" }), { found: true, model: "inherit" } as Definition, "haiku", "claude-opus-5-5"],
    ["a definition without a model takes the session default", spawn({ subagentType: "reviewer" }), { found: true } as Definition, "haiku", "haiku"],
    ["general-purpose inherits the parent's", spawn(), none, "", "claude-opus-5-5"],
    ["general-purpose takes the session default", spawn(), none, "sonnet", "sonnet"],
    ["an unknown type stays untagged", spawn({ subagentType: "Explore" }), none, "", undefined],
  ])("%s", (_name, e, definition, subagentDefault, expected) => {
    expect(agents.predictedModel(e, definition, subagentDefault)).toBe(expected);
  });

  it("names the family of a full model id", () => {
    expect(agents.modelAlias("claude-sonnet-5-5")).toBe("sonnet");
    expect(agents.modelAlias("claude-fable-5-2")).toBe("fable");
    expect(agents.modelAlias("gpt-x")).toBe("gpt-x");
  });

  it("reads the model from an agent file's frontmatter only", () => {
    expect(agents.frontmatterModel('---\nname: r\nmodel: "haiku"\n---\nmodel: opus')).toBe("haiku");
    expect(agents.frontmatterModel("---\nname: r\n---\nmodel: opus")).toBeUndefined();
    expect(agents.frontmatterModel("model: opus")).toBeUndefined();
  });

  it("prefixes the description once and leaves unknown models alone", () => {
    expect(agents.taggedDescription("Polling agent status", "claude-sonnet-5-5")).toBe("sonnet: Polling agent status");
    expect(agents.taggedDescription("haiku: locate handler", "claude-opus-5-5")).toBe("haiku: locate handler");
    expect(agents.taggedDescription("Polling agent status", undefined)).toBe("Polling agent status");
  });
});
