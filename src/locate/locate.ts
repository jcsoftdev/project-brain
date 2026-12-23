import type { FileSymbols } from "../graph/store.js";
import { createClaudeCodeClient } from "../llm/claude-code-client.js";
import type { LlmClient } from "../llm/client.js";
import type { FileMap } from "./file-map.js";

export const LOCATE_MAX_FILES = 10;
const LOCATE_TIMEOUT_MS = 20_000;

const SYSTEM_PROMPT = "You locate code. Reply with a JSON array of strings only, best match first, and nothing else.";

export const createLocateLlm = (): LlmClient =>
  createClaudeCodeClient({ model: "haiku", systemPrompt: SYSTEM_PROMPT, effort: "low", timeoutMs: LOCATE_TIMEOUT_MS });

export const buildLocatePrompt = (map: string, question: string): string =>
  `Files and the symbols they define:
${map}

Question: ${question}
Return up to ${LOCATE_MAX_FILES} paths most likely to contain the answer, copied exactly from the text before each colon.`;

function repliedPaths(reply: string): string[] {
  const array = reply.match(/\[[\s\S]*\]/)?.[0];
  if (!array) return [];
  try {
    const parsed = JSON.parse(array) as unknown[];
    return parsed.filter((p): p is string => typeof p === "string").map((p) => p.split(":")[0]!.trim());
  } catch {
    return [];
  }
}

export async function locateFiles(question: string, map: FileMap, llm: LlmClient): Promise<FileSymbols[]> {
  const known = new Map(map.files.map((f) => [f.path, f]));
  const paths = new Set(repliedPaths(await llm.complete(buildLocatePrompt(map.text, question))));
  return [...paths].flatMap((p) => known.get(p) ?? []).slice(0, LOCATE_MAX_FILES);
}
