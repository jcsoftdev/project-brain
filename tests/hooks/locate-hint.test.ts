import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCATE_HINT, isLocateQuestion, locateHintFor } from "../../src/hooks/locate-hint.js";
import { runSuggest } from "../../src/commands/suggest.js";

let indexed: string;
let plain: string;
beforeAll(async () => {
  indexed = await mkdtemp(join(tmpdir(), "locate-indexed-"));
  plain = await mkdtemp(join(tmpdir(), "locate-plain-"));
  await mkdir(join(indexed, ".project-brain"));
  await writeFile(join(indexed, ".project-brain", "project.json"), '{"projectId":"demo"}');
});
afterAll(async () => {
  await Promise.all([indexed, plain].map((d) => rm(d, { recursive: true, force: true })));
});

describe("isLocateQuestion", () => {
  it.each([
    "Where do we decide how many cores a build may take?",
    "which file handles the retries",
    "¿Dónde se valida el token?",
    "busca dónde está el límite de reintentos",
    "¿En qué archivo se calcula el precio?",
    "donde evitamos indexar dos veces",
    "dónde validas el token",
    "¿dónde lo validamos?",
    "where's the login handled",
    "find where we check the token",
  ])("recognises %p", (p) => expect(isLocateQuestion(p)).toBe(true));
  it.each([
    "fix the login bug",
    "add a retry in cases where the server fails",
    "implementa el paso 1",
    "Add a page where we can list invoices",
    "arregla el bug donde la tabla no carga",
    "ok",
    `where is this from? ${"log line ".repeat(80)}`,
  ])("ignores %p", (p) => expect(isLocateQuestion(p)).toBe(false));
});

describe("locateHintFor", () => {
  const question = "where is the token checked?";
  it("needs the feature on and an indexed project", () => {
    expect(locateHintFor(question, indexed, () => true)).toBe(LOCATE_HINT);
    expect(locateHintFor(question, indexed, () => false)).toBeNull();
    expect(locateHintFor(question, plain, () => true)).toBeNull();
    expect(locateHintFor("fix the token check", indexed, () => true)).toBeNull();
  });
});

describe("runSuggest", () => {
  const run = async (locateHint: () => string | null) => {
    const printed: string[] = [];
    await runSuggest(JSON.stringify({ prompt: "where is the token checked in this project?", cwd: indexed }), {
      print: (l) => printed.push(l),
      pick: async () => ["Suggested skill: demo — x"],
      upgradeNotice: async () => null,
      taskContext: async () => null,
      locateHint,
    });
    return printed;
  };
  it("prints the hint beside the picker's lines, and nothing extra without one", async () => {
    expect(await run(() => LOCATE_HINT)).toEqual([LOCATE_HINT, "Suggested skill: demo — x"]);
    expect(await run(() => null)).toEqual(["Suggested skill: demo — x"]);
  });
});
