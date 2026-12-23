import type { SearchResult } from "../types.js";
import { looksLikeTest } from "../okf/audit.js";

export const FUSED_CANDIDATES = 200;
const LEADING_RUN = 3;
const OTHER_RUN = 2;
const CODE_SHARE = 2 / 3;

const PROSE_EXTENSION = /\.(md|mdx|txt|rst|adoc|pdf|docx|xlsx)$/i;
const FILE_EXTENSION = /\.[a-z0-9]+$/i;

export function isImplementationSource(source: string): boolean {
  return !source.includes(":") && FILE_EXTENSION.test(source) && !PROSE_EXTENSION.test(source) && !looksLikeTest(source);
}

function splitByKind(results: SearchResult[]): { implementation: SearchResult[]; supporting: SearchResult[] } {
  const implementation: SearchResult[] = [];
  const supporting: SearchResult[] = [];
  for (const r of results) (isImplementationSource(r.source) ? implementation : supporting).push(r);
  return { implementation, supporting };
}

export function balancedPool(ranked: SearchResult[], size: number): SearchResult[] {
  const { implementation, supporting } = splitByKind(ranked);
  const supportingSlots = Math.max(size - Math.ceil(size * CODE_SHARE), size - implementation.length);
  const chosen = new Set([
    ...supporting.slice(0, supportingSlots),
    ...implementation.slice(0, size - Math.min(supportingSlots, supporting.length)),
  ]);
  return ranked.filter((r) => chosen.has(r));
}

export function alternateKinds(
  ranked: SearchResult[],
  limit: number,
  diversify: (group: SearchResult[], limit: number) => SearchResult[]
): SearchResult[] {
  const groups = splitByKind(ranked);
  const implementation = diversify(groups.implementation, limit);
  const supporting = diversify(groups.supporting, limit);
  const implementationLeads = (implementation[0]?.score ?? -Infinity) >= (supporting[0]?.score ?? -Infinity);
  const [leading, other] = implementationLeads ? [implementation, supporting] : [supporting, implementation];

  const out: SearchResult[] = [];
  while (out.length < limit && (leading.length > 0 || other.length > 0)) {
    out.push(...leading.splice(0, LEADING_RUN), ...other.splice(0, OTHER_RUN));
  }
  return out.slice(0, limit);
}
