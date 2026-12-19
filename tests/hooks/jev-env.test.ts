import { describe, it, expect, afterEach, beforeEach } from "bun:test";
import { mkdtemp, rm, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute, exportJevEnv, type JevEnvContext } from "../../src/hooks/jev-env.js";
import { removeRerankerToken, tokenExportPath } from "../../src/rerank/token.js";
import { installedHookCommand, removeJevEnvHooks, upsertJevEnvHooks, upsertRoutingHooks } from "../../src/hooks/claude-settings.js";
import type { SetupContext } from "../../src/setup/units.js";

const SOURCE_LINE = "if [ -r '/data/typesafe-env.sh' ]; then . '/data/typesafe-env.sh'; fi";

/** In-memory env file: records every append. */
function memCtx(
  opts: { env?: Record<string, string>; token?: string | null; file?: string | null } = {}
) {
  const writes: Array<{ path: string; data: string }> = [];
  const exported: string[] = [];
  const ctx: JevEnvContext = {
    env: { CLAUDE_ENV_FILE: "/env-file", ...opts.env },
    readFile: async () => opts.file ?? null,
    appendFile: async (path, data) => {
      writes.push({ path, data });
    },
    resolveToken: async () => (opts.token === undefined ? "tok-123" : opts.token),
    exportPath: "/data/typesafe-env.sh",
    writeExport: async (data) => void exported.push(data),
  };
  return { ctx, writes, exported };
}

describe("exportJevEnv", () => {
  it("keeps the token out of CLAUDE_ENV_FILE, which Claude Code copies into command lines", async () => {
    const { ctx, writes, exported } = memCtx();
    expect(await exportJevEnv(ctx)).toBe(true);
    expect(writes).toEqual([{ path: "/env-file", data: `${SOURCE_LINE}\n` }]);
    expect(exported).toEqual(["export TYPESAFE_API_KEY='tok-123'\n"]);
  });

  it("POSIX-escapes a single quote in the token", async () => {
    const { ctx, exported } = memCtx({ token: "a'b$c" });
    await exportJevEnv(ctx);
    expect(exported[0]).toBe("export TYPESAFE_API_KEY='a'\\''b$c'\n");
  });

  describe("against real files", () => {
    let dir: string;
    const dataDir = () => join(dir, "it's data");
    const envFile = () => join(dir, "env.sh");
    const saved = { CLAUDE_ENV_FILE: process.env.CLAUDE_ENV_FILE, TYPESAFE_API_KEY: process.env.TYPESAFE_API_KEY };

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "pb-jev-env-"));
      process.env.CLAUDE_ENV_FILE = envFile();
      delete process.env.TYPESAFE_API_KEY;
    });
    afterEach(async () => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await rm(dir, { recursive: true, force: true });
    });

    const tokenInShell = () => Bun.spawnSync(["sh", "-ec", `. "$1"; printf %s "$TYPESAFE_API_KEY"`, "sh", envFile()], { env: { PATH: process.env.PATH! } });

    it("reaches a shell that sources the env file, from a private file", async () => {
      const token = `we'ird "tok" $HOME \`x\``;
      await execute(async () => token, dataDir());

      expect(tokenInShell().stdout.toString()).toBe(token);
      expect(await readFile(envFile(), "utf8")).not.toContain("tok");
      expect((await stat(tokenExportPath(dataDir()))).mode & 0o777).toBe(0o600);
    });

    it("hands a rotated token to the same session", async () => {
      await execute(async () => "old", dataDir());
      await execute(async () => "new", dataDir());
      expect(tokenInShell().stdout.toString()).toBe("new");
      expect((await readFile(envFile(), "utf8")).trim().split("\n")).toHaveLength(1);
    });

    it("removing the token deletes the private file and leaves the shell working", async () => {
      await execute(async () => "tok", dataDir());
      await removeRerankerToken(dataDir());
      expect(await Bun.file(tokenExportPath(dataDir())).exists()).toBe(false);
      expect(tokenInShell()).toMatchObject({ exitCode: 0 });
    });
  });

  it("skips when the process env already has the key", async () => {
    const { ctx, writes } = memCtx({ env: { TYPESAFE_API_KEY: "already" } });
    expect(await exportJevEnv(ctx)).toBe(false);
    expect(writes).toHaveLength(0);
  });

  it("skips when no token resolves", async () => {
    const { ctx, writes } = memCtx({ token: null });
    expect(await exportJevEnv(ctx)).toBe(false);
    expect(writes).toHaveLength(0);
  });

  it("skips when CLAUDE_ENV_FILE is unset", async () => {
    const { ctx, writes } = memCtx();
    delete ctx.env.CLAUDE_ENV_FILE;
    expect(await exportJevEnv(ctx)).toBe(false);
    expect(writes).toHaveLength(0);
  });

  it("does not duplicate an export already in the file", async () => {
    const { ctx, writes } = memCtx({ file: `export OTHER=1\n${SOURCE_LINE}\n` });
    expect(await exportJevEnv(ctx)).toBe(false);
    expect(writes).toHaveLength(0);
  });

  it("creates the env file with mode 0600 and leaves an existing file's mode alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pb-jev-env-"));
    const prevFile = process.env.CLAUDE_ENV_FILE;
    const prevKey = process.env.TYPESAFE_API_KEY;
    try {
      const { chmod } = await import("node:fs/promises");
      const created = join(dir, "new.sh");
      const existing = join(dir, "old.sh");
      await writeFile(existing, "");
      await chmod(existing, 0o644);
      delete process.env.TYPESAFE_API_KEY;
      const token = async () => "tok";
      process.env.CLAUDE_ENV_FILE = created;
      await execute(token, dir);
      expect((await stat(created)).mode & 0o777).toBe(0o600);
      process.env.CLAUDE_ENV_FILE = existing;
      await execute(token, dir);
      expect((await stat(existing)).mode & 0o777).toBe(0o644);
    } finally {
      if (prevFile === undefined) delete process.env.CLAUDE_ENV_FILE;
      else process.env.CLAUDE_ENV_FILE = prevFile;
      if (prevKey !== undefined) process.env.TYPESAFE_API_KEY = prevKey;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("starts a new line when the file does not end with one", async () => {
    const { ctx, writes } = memCtx({ file: "export OTHER=1" });
    await exportJevEnv(ctx);
    expect(writes[0]!.data.startsWith("\nif [ -r ")).toBe(true);
  });

  it("execute() prints nothing and never exposes the token", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pb-jev-env-"));
    const out: string[] = [];
    const realOut = process.stdout.write;
    const realErr = process.stderr.write;
    const prevFile = process.env.CLAUDE_ENV_FILE;
    const prevKey = process.env.TYPESAFE_API_KEY;
    try {
      process.env.CLAUDE_ENV_FILE = join(dir, "env.sh");
      delete process.env.TYPESAFE_API_KEY;
      process.stdout.write = ((c: unknown) => (out.push(String(c)), true)) as typeof process.stdout.write;
      process.stderr.write = ((c: unknown) => (out.push(String(c)), true)) as typeof process.stderr.write;
      await execute(async () => "tok", dir);
    } finally {
      process.stdout.write = realOut;
      process.stderr.write = realErr;
      if (prevFile === undefined) delete process.env.CLAUDE_ENV_FILE;
      else process.env.CLAUDE_ENV_FILE = prevFile;
      if (prevKey !== undefined) process.env.TYPESAFE_API_KEY = prevKey;
      await rm(dir, { recursive: true, force: true });
    }
    expect(out.join("")).toBe("");
  });
});

describe("upsertJevEnvHooks / removeJevEnvHooks", () => {
  const sessionStart = (s: any): any[] => s.hooks?.SessionStart ?? [];

  it("installs a short-timeout SessionStart group", () => {
    const [group] = sessionStart(upsertJevEnvHooks(null));
    expect(group.hooks[0]).toMatchObject({
      type: "command",
      command: installedHookCommand("project-brain jev-env"),
      timeout: 5,
    });
    expect(group.hooks[0].statusMessage).toStartWith("project-brain:");
  });

  it("is idempotent and does not mutate its input", () => {
    const once = upsertJevEnvHooks(null);
    expect(upsertJevEnvHooks(once)).toEqual(once);
    const existing = { hooks: { SessionStart: [] as any[] } };
    upsertJevEnvHooks(existing);
    expect(existing.hooks.SessionStart).toHaveLength(0);
  });

  it("preserves other hooks and settings on both upsert and remove", () => {
    const withRouting = upsertRoutingHooks({ permissions: { allow: ["Bash(ls:*)"] } }, { strict: false });
    const both: any = upsertJevEnvHooks(withRouting);
    expect(sessionStart(both)).toHaveLength(2);

    const removed: any = removeJevEnvHooks(both);
    expect(sessionStart(removed).map((g: any) => g.hooks[0].command)).toEqual([
      installedHookCommand("project-brain routing-rules"),
    ]);
    expect(removed.permissions).toEqual({ allow: ["Bash(ls:*)"] });
  });

  it("removal drops the SessionStart key when empty and tolerates absence", () => {
    expect((removeJevEnvHooks(upsertJevEnvHooks(null)) as any).hooks.SessionStart).toBeUndefined();
    expect(() => removeJevEnvHooks(null)).not.toThrow();
  });
});

describe("config:reranker unit with the export hook", () => {
  const dirs: string[] = [];
  const shellToken = process.env.TYPESAFE_API_KEY;
  beforeEach(() => {
    delete process.env.TYPESAFE_API_KEY;
  });
  afterEach(async () => {
    if (shellToken === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = shellToken;
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  async function context(): Promise<SetupContext> {
    const dir = await mkdtemp(join(tmpdir(), "pb-jev-unit-"));
    dirs.push(dir);
    return {
      dataDir: join(dir, "data"),
      installed: [],
      serverPath: "/usr/local/bin/project-brain",
      claudeSettingsPath: join(dir, "settings.json"),
      recordConfigPath: join(dir, "record-config.json"),
      selectionPath: join(dir, "setup-selection.json"),
      skillTargetDirs: [join(dir, "skills")],
      recordConnection: { mode: "fresh", cdpPort: 9222 },
      hookStrict: { routing: false, worktree: false },
      skipOllama: true,
    };
  }

  async function unit() {
    const { otherUnits } = await import("../../src/setup/units.js");
    return otherUnits().find((u) => u.id === "config:reranker")!;
  }

  it("apply installs token and hook; remove takes both", async () => {
    const u = await unit();
    const ctx = await context();
    ctx.rerankerToken = "sk-1";

    expect(await u.inspect(ctx)).toBe("absent");
    await u.apply(ctx);
    expect(await u.inspect(ctx)).toBe("current");
    expect(await readFile(ctx.claudeSettingsPath, "utf8")).toContain("project-brain jev-env");

    await u.remove(ctx);
    expect(await u.inspect(ctx)).toBe("absent");
    expect(await readFile(ctx.claudeSettingsPath, "utf8")).not.toContain("jev-env");
  });

  it("an env-only token is current, never stale, and setup-less inspect writes nothing", async () => {
    const u = await unit();
    const ctx = await context();
    const prev = process.env.TYPESAFE_API_KEY;
    process.env.TYPESAFE_API_KEY = "env-only";
    try {
      expect(await u.inspect(ctx)).toBe("current");
    } finally {
      if (prev === undefined) delete process.env.TYPESAFE_API_KEY;
      else process.env.TYPESAFE_API_KEY = prev;
    }
  });

  it("apply keeps the file token over a stale env token", async () => {
    const u = await unit();
    const ctx = await context();
    const { writeRerankerToken, resolveRerankerToken } = await import("../../src/rerank/token.js");
    await writeRerankerToken(ctx.dataDir, "new-file-token");
    const prev = process.env.TYPESAFE_API_KEY;
    process.env.TYPESAFE_API_KEY = "old-env-token";
    try {
      await u.apply(ctx);
      expect(await resolveRerankerToken({ dataDir: ctx.dataDir, env: {} })).toBe("new-file-token");
    } finally {
      if (prev === undefined) delete process.env.TYPESAFE_API_KEY;
      else process.env.TYPESAFE_API_KEY = prev;
    }
  });

  it("remove says running sessions keep the token until restart", async () => {
    const u = await unit();
    const ctx = await context();
    ctx.rerankerToken = "sk-1";
    await u.apply(ctx);
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
    try {
      await u.remove(ctx);
    } finally {
      console.log = orig;
    }
    expect(logs.join("\n")).toContain("restart");
  });

  it("a token without the hook is stale, and apply heals it without prompting", async () => {
    const u = await unit();
    const ctx = await context();
    const { writeRerankerToken, resolveRerankerToken } = await import("../../src/rerank/token.js");
    await writeRerankerToken(ctx.dataDir, "existing-token");
    await writeFile(ctx.claudeSettingsPath, JSON.stringify({ theme: "dark" }));

    const prev = process.env.TYPESAFE_API_KEY;
    delete process.env.TYPESAFE_API_KEY;
    let prompted = false;
    ctx.promptRerankerToken = async () => {
      prompted = true;
      return null;
    };
    try {
      expect(await u.inspect(ctx)).toBe("stale");
      await u.apply(ctx);
      expect(prompted).toBe(false);
      expect(await u.inspect(ctx)).toBe("current");
      expect(await resolveRerankerToken({ dataDir: ctx.dataDir, env: {} })).toBe("existing-token");
      expect(JSON.parse(await readFile(ctx.claudeSettingsPath, "utf8")).theme).toBe("dark");
    } finally {
      if (prev !== undefined) process.env.TYPESAFE_API_KEY = prev;
    }
  });
});
