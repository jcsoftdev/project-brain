import type { SymbolHit } from "../graph/store.js";

export type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** Canonical tool result: stringified-JSON content (backward compat) + structuredContent (2026 spec). */
export function jsonResult(payload: Record<string, unknown>, isError?: boolean): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  };
}

/** Format a SymbolHit as a single line: path:start_line  kind name — signature */
export function formatHit(hit: SymbolHit): string {
  return `${hit.path}:${hit.start_line}  ${hit.kind} ${hit.name} — ${hit.signature}`;
}

/** Format an array of SymbolHits into a newline-joined string. */
export function formatHits(hits: SymbolHit[]): string {
  return hits.map(formatHit).join("\n");
}

/** Guard: return an error result when graph store is unavailable. */
export function graphUnavailable(): ToolResult {
  return jsonResult({ error: "graph store not available", code: "GRAPH_UNAVAILABLE" }, true);
}

export function projectNotFoundMessage(project: string, missing: string): string {
  return (
    `project "${project}" is not registered, or has no ${missing} yet. ` +
    `Run \`project-brain init\` in that project, then \`project-brain sync\`.`
  );
}

export function projectNotFound(project: string, missing: string, payload: Record<string, unknown> = {}): ToolResult {
  return jsonResult({ ...payload, error: projectNotFoundMessage(project, missing), code: "PROJECT_NOT_FOUND" }, true);
}
