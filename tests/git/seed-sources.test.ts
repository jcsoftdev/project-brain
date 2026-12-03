import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { join } from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { commitDistance, listCheckouts, orderSeedSources } from "../../src/git/worktree.js";
import { seedSources } from "../../src/commands/init.js";

describe("orderSeedSources", () => {
  const main = "/repo";
  const cases: Array<{ name: string; distances: Record<string, number | null>; expected: string[] }> = [
    { name: "nearest history first", distances: { "/repo": 9, "/wt/a": 2, "/wt/b": 0 }, expected: ["/wt/b", "/wt/a", "/repo"] },
    { name: "main wins a tie", distances: { "/wt/a": 1, "/repo": 1 }, expected: ["/repo", "/wt/a"] },
    { name: "unknown distance goes last", distances: { "/wt/a": null, "/repo": 40 }, expected: ["/repo", "/wt/a"] },
  ];

  for (const { name, distances, expected } of cases) {
    it(name, () => {
      const sources = Object.entries(distances).map(([root, distance]) => ({ root, project: root, distance }));
      expect(orderSeedSources(sources, main).map((source) => source.root)).toEqual(expected);
    });
  }
});

describe("seedSources on a real repository", () => {
  let dir: string;
  let main: string;
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const commit = async (cwd: string, name: string) => {
    await writeFile(join(cwd, name), name);
    git(cwd, "add", name);
    git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", name);
  };

  beforeAll(async () => {
    dir = realpathSync(await mkdtemp(join(tmpdir(), "pb-seed-sources-")));
    main = join(dir, "repo");
    spawnSync("mkdir", ["-p", main]);
    git(main, "init", "-q", "-b", "main");
    await commit(main, "a");
    git(main, "worktree", "add", "-q", join(dir, "near"), "-b", "near");
    await commit(main, "b");
    await commit(main, "c");
    git(main, "worktree", "add", "-q", "--detach", join(dir, "new"), "HEAD~2");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("lists every checkout with its HEAD, main first", () => {
    const checkouts = listCheckouts(main);
    expect(checkouts.map((checkout) => checkout.root)).toEqual([main, join(dir, "near"), join(dir, "new")]);
    expect(checkouts.every((checkout) => checkout.head?.length === 40)).toBe(true);
  });

  it("counts the commits two checkouts do not share", () => {
    expect(commitDistance(join(dir, "new"), "main", "HEAD")).toBe(2);
    expect(commitDistance(join(dir, "new"), "near", "HEAD")).toBe(0);
  });

  it("offers the other checkouts, nearest history first, never the worktree itself", async () => {
    const sources = await seedSources(join(dir, "new"), main);
    expect(sources.map((source) => [source.root, source.distance])).toEqual([
      [join(dir, "near"), 0],
      [main, 2],
    ]);
  });
});
