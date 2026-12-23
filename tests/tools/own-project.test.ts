import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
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

describe("tools called without a project", () => {
  let root: string;
  let client: Client;

  beforeAll(async () => {
    root = await makeTempProject("pb-own-project-");
    const { server } = await createServer({ dbPath: join(root, "data"), dataDir: root, projectRoot: root, embeddings });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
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

  it("an explicit project wins, and a server without one asks for it", () => {
    expect(withOwnProject({ project: "other" }, { projectId: "own" }).project).toBe("other");
    expect(withOwnProject({}, { projectId: "own" }).project).toBe("own");
    expect(() => withOwnProject({}, {})).toThrow("pass `project`");
  });
});
