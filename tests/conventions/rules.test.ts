import { describe, expect, it } from "bun:test";
import { checkConventions, parseConventions, type Conventions } from "../../src/conventions/rules.js";

const rule = (overrides: Record<string, unknown> = {}) => ({
  id: "custom-errors",
  kind: "forbid-pattern",
  message: "Throw a DomainError subclass, not a bare Error.",
  scope: "src/**/*.ts",
  match: "throw new Error\\(",
  ...overrides,
});

const parsed = (raw: unknown): Conventions => {
  const { conventions } = parseConventions(raw);
  if (conventions === null) throw new Error("expected conventions");
  return conventions;
};

describe("parseConventions", () => {
  it("blocks by default, because a confirmed convention must always apply", () => {
    expect(parsed({ rules: [rule()] }).mode).toBe("block");
  });

  it("keeps an explicit warn", () => {
    expect(parsed({ mode: "warn", rules: [rule()] }).mode).toBe("warn");
  });

  it.each([
    ["not an object", 3, "conventions.json must be a JSON object"],
    ["rules missing", {}, '"rules" must be an array'],
  ])("rejects a file that is %s", (_name, raw, warning) => {
    const result = parseConventions(raw);
    expect(result.conventions).toBeNull();
    expect(result.warnings).toContain(warning);
  });

  it.each([
    ["no id", { id: "" }, 'rules[0] needs an "id"; ignored'],
    ["an unknown kind", { kind: "require-pattern" }, 'rule "custom-errors" needs "kind": "forbid-import" or "forbid-pattern"; ignored'],
    ["no message", { message: " " }, 'rule "custom-errors" needs a "message"; ignored'],
    ["no scope", { scope: [] }, 'rule "custom-errors" needs "scope": a glob or an array of globs; ignored'],
    ["an invalid regex", { match: "(" }, 'rule "custom-errors" needs "match": a valid regular expression; ignored'],
  ])("skips a rule with %s and keeps the others", (_name, broken, warning) => {
    const result = parseConventions({ rules: [rule(broken), rule({ id: "kept" })] });
    expect(result.warnings).toContain(warning);
    expect(result.conventions?.rules.map((one) => one.id)).toEqual(["kept"]);
  });

  it("skips a repeated id", () => {
    const result = parseConventions({ rules: [rule(), rule()] });
    expect(result.conventions?.rules).toHaveLength(1);
    expect(result.warnings).toContain('rules[1] repeats the id "custom-errors"; ignored');
  });

  it("falls back to block on an unknown mode", () => {
    const result = parseConventions({ mode: "loud", rules: [rule()] });
    expect(result.conventions?.mode).toBe("block");
    expect(result.warnings).toContain('"mode" must be "block" or "warn"; using "block"');
  });
});

describe("checkConventions", () => {
  const conventions = parsed({
    rules: [
      rule({ baseline: ["src/legacy/billing.ts"] }),
      { id: "no-direct-db", kind: "forbid-import", message: "Use a repository.", scope: ["src/**/controllers/**"], match: "^pg$" },
    ],
  });

  it("flags a violation the edit adds", () => {
    const found = checkConventions(conventions, { file: "src/orders/create.ts", before: "", after: 'throw new Error("x")' });
    expect(found.map((one) => [one.rule.id, one.found])).toEqual([["custom-errors", ["throw new Error("]]]);
  });

  it("ignores a violation that was already there before the edit", () => {
    const old = 'throw new Error("old")';
    expect(checkConventions(conventions, { file: "src/orders/create.ts", before: old, after: `${old}\nconst x = 1` })).toEqual([]);
  });

  it("flags a second copy of a violation that already existed once", () => {
    const old = 'throw new Error("old")';
    const found = checkConventions(conventions, { file: "src/orders/create.ts", before: old, after: `${old}\n${old}` });
    expect(found).toHaveLength(1);
  });

  it("never checks a baseline file", () => {
    expect(checkConventions(conventions, { file: "src/legacy/billing.ts", before: "", after: 'throw new Error("x")' })).toEqual([]);
  });

  it("never checks a file outside the scope", () => {
    expect(checkConventions(conventions, { file: "scripts/seed.ts", before: "", after: 'throw new Error("x")' })).toEqual([]);
  });

  it("flags a forbidden import the edit adds, matched on the specifier only", () => {
    const file = "src/orders/controllers/create.ts";
    const found = checkConventions(conventions, { file, before: "", after: 'import { Pool } from "pg";\nconst note = "pg";' });
    expect(found.map((one) => [one.rule.id, one.found])).toEqual([["no-direct-db", ["pg"]]]);
  });

  it("does not flag an import that only resembles the forbidden one", () => {
    const file = "src/orders/controllers/create.ts";
    expect(checkConventions(conventions, { file, before: "", after: 'import x from "pg-format";' })).toEqual([]);
  });
});
