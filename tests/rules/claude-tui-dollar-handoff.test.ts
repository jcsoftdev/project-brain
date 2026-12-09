import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const TUI = join(import.meta.dir, "../../templates/claude-tui");
const DOLLAR_TO_EXPRESSION = /\b(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?(?:function\s*\w*\s*)?\(\s*\$\s*[:,)]/g;
const DOLLAR_CALL = /\b(\w+)\(\s*\$\s*[,)]/g;

interface ModFile {
  file: string;
  text: string;
  isEntry: boolean;
  mod: string;
}

function modFiles(): ModFile[] {
  return readdirSync(TUI).flatMap((mod) => {
    const hooks = join(TUI, mod, "hooks");
    const manifest = join(hooks, "hooks.json");
    if (!existsSync(manifest)) return [];
    const entries = new Set((JSON.parse(readFileSync(manifest, "utf-8")).modules as string[]).map((m) => m.replace(/^\.\//, "")));
    return readdirSync(hooks)
      .filter((name) => name.endsWith(".tsx"))
      .map((name) => ({ file: `${mod}/hooks/${name}`, text: readFileSync(join(hooks, name), "utf-8"), isEntry: entries.has(name), mod }));
  });
}

const helperFiles = (): ModFile[] => modFiles().filter((one) => !one.isEntry);

const expressionNames = (text: string): string[] => [...text.matchAll(DOLLAR_TO_EXPRESSION)].map((m) => m[1]!);

function expressionsCalledFromHelpers(files: ModFile[]): string[] {
  return files
    .filter((one) => !one.isEntry)
    .flatMap(({ file, text, mod }) => {
      const expressions = new Set(files.filter((other) => other.mod === mod).flatMap((other) => expressionNames(other.text)));
      return [...text.matchAll(DOLLAR_CALL)].filter((m) => expressions.has(m[1]!)).map((m) => `${file}: ${m[1]}`);
    });
}

describe("Claude Code TUI mods: $ handed to helpers outside the module entry", () => {
  it("goes only into function declarations, which the mod loader follows", () => {
    const offenders = helperFiles().flatMap(({ file, text }) =>
      [...text.matchAll(DOLLAR_TO_EXPRESSION)].map((m) => `${file}: ${m[1]}`)
    );
    expect(offenders).toEqual([]);
  });

  it("is never handed from a helper file to a function expression, even one the entry file defines", () => {
    expect(expressionsCalledFromHelpers(modFiles())).toEqual([]);
  });

  it("would have caught the entry's arrow helper that a notify helper called with $", () => {
    const files: ModFile[] = [
      { mod: "m", file: "m/hooks/register.tsx", isEntry: true, text: "export const env = async ($: Api, name: string) => '';" },
      { mod: "m", file: "m/hooks/feat-notify.tsx", isEntry: false, text: "const home = await env($, 'HOME')" },
    ];
    expect(expressionsCalledFromHelpers(files)).toEqual(["m/hooks/feat-notify.tsx: env"]);
  });

  it("would have caught the arrow helpers that kept the activity pane from loading", () => {
    const arrow = "const readDefinition = async ($: Api, type: string): Promise<Definition> => {";
    expect([...arrow.matchAll(DOLLAR_TO_EXPRESSION)].map((m) => m[1])).toEqual(["readDefinition"]);
    expect([..."async function readDefinition($: Api, type: string) {".matchAll(DOLLAR_TO_EXPRESSION)]).toEqual([]);
  });
});
