import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "../../src/cli.ts");
const PROMPT = "where is the worktree boundary decided in the code";

describe("project-brain search in a directory with no index", () => {
  let home: string;
  let cwd: string;
  let ollama: ReturnType<typeof Bun.serve>;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "pb-search-unindexed-"));
    cwd = join(home, "ghost");
    await mkdir(cwd);
    ollama = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: () => new Promise<Response>(() => {}) });
  });
  afterAll(async () => {
    await ollama.stop(true);
    await rm(home, { recursive: true, force: true });
  });

  const run = async (args: string[], stdin = "") => {
    const proc = Bun.spawn(["bun", CLI, "search", ...args], {
      cwd,
      env: { ...process.env, HOME: home, BRAIN_OLLAMA_HOSTS: ollama.url.origin, BRAIN_OLLAMA_INTERACTIVE_HOST: "off" },
      stdin: new Blob([stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, out, err };
  };

  it("says so and exits 1, even when Ollama never answers", async () => {
    const { code, out, err } = await run([PROMPT]);
    expect(err).toContain('project "ghost" is not registered');
    expect(out).toBe("");
    expect(code).toBe(1);
  }, 15_000);

  it("keeps the prompt hook silent with exit 0", async () => {
    const { code, out, err } = await run(["--stdin"], JSON.stringify({ prompt: PROMPT }));
    expect(err).not.toContain("is not registered");
    expect(out).toBe("");
    expect(code).toBe(0);
  }, 15_000);
});
