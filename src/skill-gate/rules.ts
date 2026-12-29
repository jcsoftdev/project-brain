import { classifyPath } from "../style-guard/rules.js";

export const WORK_UNIT_LINES = 400;

export interface Requirement {
  skills: readonly string[];
  because: string;
}

export const REQUIREMENTS = {
  code: { skills: ["brain-style"], because: "Editing a code file" },
  commit: { skills: ["work-unit-commits"], because: `A commit over ${WORK_UNIT_LINES} changed lines` },
  review: { skills: ["gentle-ai-review", "code-review"], because: "Delegating a review" },
} as const satisfies Record<string, Requirement>;

const REVIEW_DESCRIPTION = /^\s*(?:[\w.-]+:\s*)?(?:review|refute)\b(?!-)/i;
const REVIEW_AGENT = /^review-/;

export const isCodeEdit = (filePath: string): boolean => {
  const verdict = classifyPath(filePath);
  return verdict.kind === "apply" && verdict.skills.includes("brain-style");
};

export const isReviewDelegation = (description: string, subagentType: string): boolean =>
  REVIEW_DESCRIPTION.test(description) || REVIEW_AGENT.test(subagentType);

export const skillName = (invoked: string): string => invoked.slice(invoked.lastIndexOf(":") + 1);

export const changedLines = (numstat: string): number =>
  numstat.split("\n").reduce((sum, row) => {
    const [added, deleted] = row.split("\t");
    return sum + (Number(added) || 0) + (Number(deleted) || 0);
  }, 0);

export const BUILT_IN_AGENTS_WITH_SKILL: ReadonlySet<string> = new Set(["general-purpose", "claude"]);

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;

const toolList = (frontmatter: string, key: string): string[] | null => {
  const value = new RegExp(`^${key}:\\s*(.*)$`, "m").exec(frontmatter)?.[1];
  if (value === undefined) return null;
  return value.replace(/[[\]"']/g, "").split(/[\s,]+/).filter((tool) => tool !== "");
};

const namesSkill = (tools: string[]): boolean => tools.some((tool) => tool === "*" || tool === "Skill" || tool.startsWith("Skill("));

export function definitionAllowsSkill(definition: string): boolean {
  const frontmatter = FRONTMATTER.exec(definition)?.[1] ?? "";
  if (namesSkill(toolList(frontmatter, "disallowedTools") ?? [])) return false;
  const tools = toolList(frontmatter, "tools");
  return tools === null || tools.length === 0 || namesSkill(tools);
}

export const exceedsWorkUnit = (numstat: string): boolean => changedLines(numstat) > WORK_UNIT_LINES;
