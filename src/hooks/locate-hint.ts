import { existsSync } from "node:fs";
import { join } from "node:path";
import { featureEnabled } from "../features.js";

const MAX_QUESTION_CHARS = 400;

const LOCATE_QUESTION: RegExp[] = [
  /(^|[.!?:]\s+|\b(find|find out|show me|tell me|know|check|locate|see|search)\s+)where('s|\s+(is|are|do|does|did|we|can|should))\b/i,
  /\b(which|what)\s+(file|function|module|class|part|code)\b/i,
  /(?<!\p{L})dónde(?!\p{L})/iu,
  /(^|[¿.!?:]\s*|(?<!\p{L})(busca|encuentra|dime|ubica|revisa|mira|sabes|saber)\s+)donde\s/iu,
  /(?<!\p{L})(qu[eé]|cu[aá]l)\s+(archivo|funci[oó]n|m[oó]dulo|clase|parte)(?!\p{L})/iu,
];

export const LOCATE_HINT =
  "Suggested tool: mcp__project-brain__locate_code — finds the files that implement something you can describe but not name";

export const isLocateQuestion = (prompt: string): boolean =>
  prompt.length <= MAX_QUESTION_CHARS && LOCATE_QUESTION.some((re) => re.test(prompt));

export function locateHintFor(prompt: string, projectDir: string, enabled = () => featureEnabled("locate")): string | null {
  if (!isLocateQuestion(prompt) || !enabled()) return null;
  return existsSync(join(projectDir, ".project-brain", "project.json")) ? LOCATE_HINT : null;
}
