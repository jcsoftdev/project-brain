import { extractImports, langForPath } from "../arch/imports.js";

export const CONVENTIONS_PATH = ".project-brain/conventions.json";

export type ConventionKind = "forbid-import" | "forbid-pattern";
export type ConventionMode = "block" | "warn";

const KINDS: ReadonlySet<string> = new Set<ConventionKind>(["forbid-import", "forbid-pattern"]);

export interface ConventionRule {
  id: string;
  kind: ConventionKind;
  message: string;
  scope: Bun.Glob[];
  scopePatterns: string[];
  match: RegExp;
  baseline: ReadonlySet<string>;
  canonical: string | null;
}

export interface Conventions {
  mode: ConventionMode;
  rules: ConventionRule[];
}

export interface ParsedConventions {
  conventions: Conventions | null;
  warnings: string[];
}

export interface EditedFile {
  file: string;
  before: string;
  after: string;
}

export interface ConventionViolation {
  rule: ConventionRule;
  found: string[];
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const toStrings = (value: unknown): string[] | null => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value as string[];
  return null;
};

const compile = (source: string): RegExp | null => {
  try {
    return new RegExp(source, "gm");
  } catch {
    return null;
  }
};

function parseRule(raw: unknown, index: number, seen: Set<string>, warnings: string[]): ConventionRule | null {
  const where = `rules[${index}]`;
  if (!isPlainObject(raw)) {
    warnings.push(`${where} must be an object; ignored`);
    return null;
  }
  const id = typeof raw.id === "string" && raw.id.trim() !== "" ? raw.id.trim() : null;
  if (id === null) {
    warnings.push(`${where} needs an "id"; ignored`);
    return null;
  }
  if (seen.has(id)) {
    warnings.push(`${where} repeats the id "${id}"; ignored`);
    return null;
  }
  if (typeof raw.kind !== "string" || !KINDS.has(raw.kind)) {
    warnings.push(`rule "${id}" needs "kind": "forbid-import" or "forbid-pattern"; ignored`);
    return null;
  }
  if (typeof raw.message !== "string" || raw.message.trim() === "") {
    warnings.push(`rule "${id}" needs a "message"; ignored`);
    return null;
  }
  const scopePatterns = (toStrings(raw.scope) ?? []).map((glob) => glob.trim()).filter(Boolean);
  if (scopePatterns.length === 0) {
    warnings.push(`rule "${id}" needs "scope": a glob or an array of globs; ignored`);
    return null;
  }
  const match = typeof raw.match === "string" && raw.match !== "" ? compile(raw.match) : null;
  if (match === null) {
    warnings.push(`rule "${id}" needs "match": a valid regular expression; ignored`);
    return null;
  }
  const baseline = toStrings(raw.baseline ?? []);
  if (baseline === null) warnings.push(`rule "${id}": "baseline" must be an array of paths; treated as empty`);
  seen.add(id);
  return {
    id,
    kind: raw.kind as ConventionKind,
    message: raw.message.trim(),
    scope: scopePatterns.map((glob) => new Bun.Glob(glob)),
    scopePatterns,
    match,
    baseline: new Set(baseline ?? []),
    canonical: typeof raw.canonical === "string" && raw.canonical !== "" ? raw.canonical : null,
  };
}

export function parseConventions(raw: unknown): ParsedConventions {
  const warnings: string[] = [];
  if (!isPlainObject(raw)) return { conventions: null, warnings: ["conventions.json must be a JSON object"] };

  const mode: ConventionMode = raw.mode === "warn" ? "warn" : "block";
  if (raw.mode !== undefined && raw.mode !== "block" && raw.mode !== "warn") {
    warnings.push('"mode" must be "block" or "warn"; using "block"');
  }
  if (!Array.isArray(raw.rules)) {
    warnings.push('"rules" must be an array');
    return { conventions: null, warnings };
  }

  const seen = new Set<string>();
  const rules = raw.rules
    .map((rule, index) => parseRule(rule, index, seen, warnings))
    .filter((rule): rule is ConventionRule => rule !== null);
  if (rules.length === 0) return { conventions: null, warnings };
  return { conventions: { mode, rules }, warnings };
}

const appliesTo = (rule: ConventionRule, file: string): boolean =>
  !rule.baseline.has(file) && rule.scope.some((glob) => glob.match(file));

const matchesOf = (rule: ConventionRule, text: string): string[] =>
  [...text.matchAll(rule.match)].map((found) => found[0]);

const importsOf = (rule: ConventionRule, file: string, text: string): string[] => {
  const lang = langForPath(file);
  if (lang === null) return [];
  return extractImports(lang, text).filter((specifier) => {
    rule.match.lastIndex = 0;
    return rule.match.test(specifier);
  });
};

const added = (before: string[], after: string[]): string[] => {
  const remaining = new Map<string, number>();
  for (const item of before) remaining.set(item, (remaining.get(item) ?? 0) + 1);
  return after.filter((item) => {
    const left = remaining.get(item) ?? 0;
    if (left === 0) return true;
    remaining.set(item, left - 1);
    return false;
  });
};

export function checkConventions(conventions: Conventions, edit: EditedFile): ConventionViolation[] {
  return conventions.rules
    .filter((rule) => appliesTo(rule, edit.file))
    .map((rule) => {
      const find = rule.kind === "forbid-import" ? importsOf : (one: ConventionRule, _file: string, text: string) => matchesOf(one, text);
      return { rule, found: added(find(rule, edit.file, edit.before), find(rule, edit.file, edit.after)) };
    })
    .filter((violation) => violation.found.length > 0);
}
