import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import { withOwnProject } from "../../src/tools/own-project.js";
import type { EmbeddingClient } from "../../src/types.js";
import { makeTempProject } from "../helpers/temp-project.js";

const embeddings: EmbeddingClient = {
  dim: 4,
  model: "stub",
  embed: async (texts) => texts.map(() => [1, 0, 0, 0]),
  isAvailable: async () => true,
};

async function connect(root: string): Promise<Client> {
  const { server } = await createServer({ dbPath: join(root, "data"), dataDir: root, projectRoot: root, embeddings });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  await client.listTools();
  return client;
}

const text = (result: Awaited<ReturnType<Client["callTool"]>>) => JSON.stringify(result.content);

describe("tools called without a project", () => {
  let root: string;
  let client: Client;

  beforeAll(async () => {
    root = await makeTempProject("pb-own-project-");
    client = await connect(root);
  });
  afterAll(async () => {
    await client.close();
    await rm(root, { recursive: true, force: true });
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return result.structuredContent as Record<string, any>;
  };

  it("only the delete tools require one", async () => {
    const { tools } = await client.listTools();
    const required = tools.filter((tool) => tool.inputSchema.required?.includes("project")).map((tool) => tool.name);
    expect(required.sort()).toEqual(["delete_knowledge", "delete_project"]);
  });

  it("write to and read from the server's own project", async () => {
    const stored = await call("add_knowledge", { content: "builds share cores", source: "note", module: "notes" });
    const { results } = await call("search_context", { query: "cores" });
    expect(results.map((r: { source: string }) => r.source)).toEqual(["note"]);
    expect((await call("expand_context", { chunk_id: results[0].chunk_id })).content).toBe("builds share cores");
    expect((await call("list_modules")).modules).toEqual(["notes"]);
    expect((await call("get_module", { module: "notes" })).chunks).toHaveLength(1);
    expect((await call("get_architecture")).chunks).toBe(1);
    expect((await call("check_health")).chunks).toBe(1);
    expect((await call("manage_adr", { action: "list" })).adrs).toEqual([]);
    await call("search_code", { query: "cores" });

    const explicit = await call("search_context", { project: stored.project, query: "cores" });
    expect(explicit.results[0].chunk_id).toBe(results[0].chunk_id);
  });

  it("sync_project reports a foreign project as an error the client can read", async () => {
    const refused = await client.callTool({ name: "sync_project", arguments: { project: "other" } });
    expect((refused.structuredContent as { code: string }).code).toBe("PROJECT_MISMATCH");
  });

  it.each(["search_context", "search_code"])("%s reports a project with no index as an error the client can read", async (name) => {
    const missing = await client.callTool({ name, arguments: { project: "ghost", query: "cores" } });
    expect(missing.isError).toBe(true);
    expect((missing.structuredContent as { code: string }).code).toBe("PROJECT_NOT_FOUND");
  });

  it("an explicit project wins", () => {
    expect(withOwnProject({ project: "other" }, { declaredProjectId: "own" }).project).toBe("other");
  });
});

describe("a server started outside an initialized project", () => {
  it("never guesses a project from the directory name", async () => {
    const root = await mkdtemp(join(tmpdir(), "pb-uninitialized-"));
    const client = await connect(root);
    try {
      const calls: [string, Record<string, unknown>][] = [
        ["search_context", { query: "cores" }],
        ["add_knowledge", { content: "a", source: "b", module: "c" }],
        ["sync_project", {}],
        ["sync_project", { project: basename(root) }],
      ];
      for (const [name, args] of calls) {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError, name).toBe(true);
        expect(text(result)).toContain("not started in an initialized project");
      }
      const { structuredContent } = await client.callTool({ name: "list_projects", arguments: {} });
      expect(structuredContent).toEqual({ projects: [] });
    } finally {
      await client.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("a server started in a worktree's index", () => {
  it("lists the ADR it just created, which lives in the base project", async () => {
    const root = await makeTempProject("pb-worktree-adr-");
    await writeFile(join(root, ".project-brain", "project.json"), JSON.stringify({ projectId: "app@feature", root }));
    const client = await connect(root);
    try {
      const adr = { title: "Share cores", context: "c", decision: "d", consequences: "e" };
      await client.callTool({ name: "manage_adr", arguments: { action: "create", ...adr } });
      const { structuredContent } = await client.callTool({ name: "manage_adr", arguments: { action: "list" } });
      expect((structuredContent as { adrs: { slug: string }[] }).adrs.map((a) => a.slug)).toEqual(["share-cores"]);
    } finally {
      await client.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
