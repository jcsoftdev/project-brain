import template from "../../templates/model-routing.md" with { type: "text" };
import {
  ROUTING_TIERS,
  ROUTING_CONTENT_VERSION,
  renderModelRoutingTable,
  type HostRoutingModels,
} from "../constants.js";
import {
  mergeRoutingConfig,
  ROUTING_CONFIG_PATH,
  type ResolvedRouting,
} from "./model-routing-config.js";
import type { AIToolRegistrar } from "../registrars/types.js";
import { REPORT_CONTRACT } from "./report-contract.js";

/**
 * Render the model-routing guidance for ONE host.
 *
 * The section is host-specific by necessity, not by preference. Four of the six
 * supported hosts default sub-agents to inheriting the parent's model, and set
 * the model in an agent DEFINITION file rather than at the call — so the old
 * single-template advice ("pass the `model` param") was simply false for most
 * of them. What ports is the tier table; what does not is every word about
 * where to put the answer.
 *
 * The template is embedded at build time (`with { type: "text" }`), not read
 * from disk at runtime — `import.meta.dir`-relative reads break under
 * `bun build --compile`, where the compiled binary has no real filesystem
 * path back to a sibling `templates/` directory.
 */
export async function getModelRoutingSection(
  registrar: AIToolRegistrar,
  resolved?: ResolvedRouting
): Promise<string> {
  const routing = registrar.routing;
  if (!routing) {
    throw new Error(`${registrar.name} has no routing descriptor — it is not an eligible host`);
  }

  const config = resolved ?? mergeRoutingConfig(null);
  const models: HostRoutingModels =
    config.models[routing.hostKey] ?? routing.models ?? { fast: null, balanced: null, deep: null };

  const tierMeanings = ROUTING_TIERS.map(
    (t) => `- **${t.tier}** — ${t.meaning}`
  ).join("\n");

  return template
    .replace(/\{\{contentVersion\}\}/g, String(ROUTING_CONTENT_VERSION))
    .replace(/\{\{tierMeanings\}\}/g, tierMeanings)
    .replace(/\{\{modelRoutingTable\}\}/g, renderRulesTable(config, models))
    .replace(/\{\{hostName\}\}/g, registrar.name)
    .replace(/\{\{howToApply\}\}/g, routing.howToApply)
    .replace(/\{\{labelRule\}\}/g, renderLabelRule(routing.labelField))
    .replace(/\{\{advisorRule\}\}/g, routing.hostKey === "claude" ? ADVISOR_RULE : "")
    .replace(/\{\{agentDefinitionRule\}\}/g, routing.hostKey === "claude" ? CLAUDE_AGENT_DEFINITION_RULE : "")
    .replace(/\{\{reportContract\}\}/g, REPORT_CONTRACT)
    .replace(/\{\{configPath\}\}/g, ROUTING_CONFIG_PATH);
}

export const ROUTING_SKILL_NAME = "brain-model-routing";

/**
 * The full section as an on-demand skill. A CLAUDE.md block loads on every turn
 * of every session, but this guidance only matters when a sub-agent is about to
 * be spawned; a skill's description is all that stays resident.
 *
 * `generator: project-brain` is the ownership marker the skills installer keys on.
 */
export async function getModelRoutingSkill(
  registrar: AIToolRegistrar,
  resolved?: ResolvedRouting
): Promise<string> {
  const body = await getModelRoutingSection(registrar, resolved);
  return `---
name: ${ROUTING_SKILL_NAME}
description: "Trigger: choosing a model or tier for a sub-agent, spawning or delegating to a sub-agent, reviewing a delegation's cost. Maps task kinds to the fast/balanced/deep tier and the model to pass."
license: Apache-2.0
metadata:
  author: jcsoftdev
  version: "${ROUTING_CONTENT_VERSION}"
  generator: project-brain
---

${body}
`;
}

/**
 * What stays in the always-loaded rules file once the skill holds the detail:
 * the one rule that must be seen BEFORE the skill can be chosen, and the label
 * rule, which is a single line.
 */
export async function getModelRoutingPointer(registrar: AIToolRegistrar): Promise<string> {
  const routing = registrar.routing;
  if (!routing) {
    throw new Error(`${registrar.name} has no routing descriptor — it is not an eligible host`);
  }
  const label = routing.labelField
    ? `\nName the model in the delegation's label (${routing.labelField}) as a prefix, e.g. \`haiku: locate auth handler\`.`
    : "";

  return `## Model routing for delegated agents

<!-- model-routing-version: ${ROUTING_CONTENT_VERSION} -->

When you delegate, pick the sub-agent's tier from the \`${ROUTING_SKILL_NAME}\` skill. Delegating is a choice, not a step: work that fits in your own context is cheaper inline.${label}
Optional overrides live in \`${ROUTING_CONFIG_PATH}\` and are already applied to the skill; do not read the file before delegating.`;
}

/**
 * Table rows come from the RESOLVED rules (built-ins plus user overrides), so a
 * retiered task shows its new tier rather than the shipped default.
 */
function renderRulesTable(config: ResolvedRouting, models: HostRoutingModels): string {
  const named = Object.values(models).some((m) => m !== null);
  const header = named ? "| Task | Tier | Model | Why |" : "| Task | Tier | Why |";
  const separator = named ? "| --- | --- | --- | --- |" : "| --- | --- | --- |";
  const rows = config.rules.map((r) =>
    named
      ? `| ${r.task} | ${r.tier} | ${models[r.tier] ?? "—"} | ${r.why} |`
      : `| ${r.task} | ${r.tier} | ${r.why} |`
  );
  return [header, separator, ...rows].join("\n");
}

/**
 * A routing decision the user cannot see is a routing decision they cannot
 * correct — so the model goes in the sub-agent's visible label.
 *
 * Rendered only where the host HAS a per-call label. Everywhere else the
 * visible name belongs to the agent definition, fixed before the call exists,
 * and there is nowhere to put a per-call prefix. Inventing a field name would
 * be worse than saying nothing.
 */
function renderLabelRule(labelField: string | null): string {
  if (labelField === null) return "";

  return `
### Name the model in the delegation's label

Nothing on screen says which model is running a sub-agent. Put it in
${labelField}, as a prefix: \`haiku: locate auth handler\`, \`opus: refute
finding #3\`. Model first — that is the part being audited at a glance.

Keep it to the bare model id. That field is meant to be 3–5 words, so
\`[deep/opus]\` spends two tokens to say what one already said.
`;
}

/**
 * Claude Code only: `--advisor` is a Claude Code flag (hidden from `--help`),
 * so no other host can act on it. Documented, not written to settings — the
 * advisor is billed per call and the user opts in per session.
 */
const ADVISOR_RULE = `
### Advisor (optional, Claude Code)

The user can start a session with a stronger model on call:
\`CLAUDE_CODE_SUBAGENT_MODEL=haiku claude --model sonnet --advisor opus\`
(also \`/advisor opus|off\` and the \`advisorModel\` setting). The main model
decides when to call it; the advisor reads the full transcript and returns
guidance (https://code.claude.com/docs/en/advisor.md). It must rank at or above
the main model, and it works on the Anthropic API only.

It earns a call at decision points: reviewing a plan before a long build,
unblocking a failure that repeated, and a final completeness check before
declaring done. It is not a free second opinion — each call sends the whole
transcript and is billed at the advisor model's rates.

\`CLAUDE_CODE_SUBAGENT_MODEL\` is only a default: the Agent call's \`model\` and an
agent's frontmatter \`model:\` still win, and the built-in Explore and Plan
sub-agents ignore it (https://code.claude.com/docs/en/sub-agents.md).
`;

const CLAUDE_AGENT_DEFINITION_RULE = `
### Agent definitions (Claude Code)

When the call names no model, \`general-purpose\`, \`Plan\` and the built-in
\`Explore\` run on the parent's model (\`general-purpose\` also honours
\`CLAUDE_CODE_SUBAGENT_MODEL\`), and \`general-purpose\` loads every CLAUDE.md. A
user agent named \`Explore\` with \`model: haiku\` replaces the built-in and keeps
its own model, which moves locate-style exploration to the fast tier; pass
\`model: sonnet\` for a question about how something works.

\`omitClaudeMd: true\` in an agent's frontmatter skips the user and project
CLAUDE.md files. Restate in the delegation prompt any rule that agent must
follow.

Keep each agent's \`description\` short: Claude chooses agents by reading them all,
and the detail belongs in the agent's body, which loads only when it runs
(https://code.claude.com/docs/en/sub-agents.md).

Haiku 5.5 bills input at five times its base rate once a prompt passes 100k
tokens, so a Haiku agent stays cheap only while its context stays small: give
it a scoped question, never a transcript.
`;

// Deliberately no re-export of a zero-arg variant. A caller who does not know
// which host they are writing for cannot produce correct guidance, and a
// convenience default would quietly resurrect the Claude-only text.
