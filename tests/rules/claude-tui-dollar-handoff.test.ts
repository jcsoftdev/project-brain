import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const TUI = join(import.meta.dir, "../../templates/claude-tui");
const DOLLAR_TO_EXPRESSION = /\b(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?(?:function\s*\w*\s*)?\(\s*\$\s*[:,)]/g;

function helperFiles(): { file: string; text: string }[] {
  return readdirSync(TUI).flatMap((mod) => {
    const hooks = join(TUI, mod, "hooks");
    const manifest = join(hooks, "hooks.json");
    if (!existsSync(manifest)) return [];
    const entries = new Set((JSON.parse(readFileSync(manifest, "utf-8")).modules as string[]).map((m) => m.replace(/^\.\//, "")));
    return readdirSync(hooks)
      .filter((name) => name.endsWith(".tsx") && !entries.has(name))
      .map((name) => ({ file: `${mod}/hooks/${name}`, text: readFileSync(join(hooks, name), "utf-8") }));
  });
}

describe("Claude Code TUI mods: $ handed to helpers outside the module entry", () => {
  it("goes only into function declarations, which the mod loader follows", () => {
    const offenders = helperFiles().flatMap(({ file, text }) =>
      [...text.matchAll(DOLLAR_TO_EXPRESSION)].map((m) => `${file}: ${m[1]}`)
    );
    expect(offenders).toEqual([]);
  });

  it("would have caught the arrow helpers that kept the activity pane from loading", () => {
    const arrow = "const readDefinition = async ($: Api, type: string): Promise<Definition> => {";
    expect([...arrow.matchAll(DOLLAR_TO_EXPRESSION)].map((m) => m[1])).toEqual(["readDefinition"]);
    expect([..."async function readDefinition($: Api, type: string) {".matchAll(DOLLAR_TO_EXPRESSION)]).toEqual([]);
  });
});
