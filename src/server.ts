import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { LanceDbStore } from "./store/lancedb.js";
import { createEmbeddingClient } from "./embeddings/factory.js";
import { makeEmbeddingResolver } from "./embeddings/resolver.js";
import { probeInteractiveLane, withLane } from "./embeddings/lane.js";
import { DB_PATH, DATA_DIR, OLLAMA_HOST, VERSION, SERVER_INSTRUCTIONS, GRAPH_DB_FILE } from "./constants.js";
import { readDeclaredProjectId, resolveProjectId, openProjectGraph } from "./commands/resolve-project.js";
import { lookupProjectRoot } from "./store/project-registry.js";
import { register as registerSearch } from "./tools/search.js";
import { register as registerSearchCode } from "./tools/search-code.js";
import { register as registerIngest } from "./tools/ingest.js";
import { register as registerModules } from "./tools/modules.js";
import { register as registerForget } from "./tools/forget.js";
import { register as registerHealth } from "./tools/health.js";
import { installedVersionProbe } from "./server/supervisor-version.js";
import { register as registerExpand } from "./tools/expand.js";
import { register as registerFindSymbol } from "./tools/find-symbol.js";
import { register as registerCallgraph } from "./tools/callgraph.js";
import { register as registerImpact } from "./tools/impact.js";
import { register as registerTracePath } from "./tools/trace-path.js";
import { register as registerRepoMap } from "./tools/repo-map.js";
import { register as registerProjects } from "./tools/projects.js";
import { register as registerAdr } from "./tools/adr.js";
import { register as registerArchitecture } from "./tools/architecture.js";
import { register as registerSyncProject } from "./tools/sync-project.js";
import { register as registerOkfCandidates } from "./tools/okf-candidates.js";
import { register as registerOkfWrite } from "./tools/okf-write.js";
import { LOCATE_TOOL_NAME, register as registerLocate } from "./tools/locate.js";
import { createLocateLlm } from "./locate/locate.js";
import { featureEnabled } from "./features.js";
import { openGraphDb } from "./graph/db.js";
import { GraphStore } from "./graph/store.js";
import { GraphCache } from "./graph/cache.js";
import { join } from "node:path";
import { mkdirSync, existsSync } from "node:fs";
import { detectGitContext } from "./git/worktree.js";
import { createRerankerWithSource } from "./rerank/factory.js";
import type { EmbeddingClient, ToolDeps } from "./types.js";
import type { Reranker } from "./rerank/jev.js";

interface ServerOptions {
  dbPath?: string;
  ollamaHost?: string;
  embedModel?: string;
  /** Injectable embeddings client — when provided, skips the startup probe entirely. */
  embeddings?: EmbeddingClient;
  /**
   * Project root whose .project-brain/graph.db holds the structural graph.
   * Defaults to process.cwd(). The graph MUST live at the project-local path
   * so the served structural tools read the SAME db that runSync writes.
   */
  projectRoot?: string;
  /**
   * Global data dir holding the project id → root registry, used to resolve
   * OTHER projects' structural graphs. Defaults to DATA_DIR.
   */
  dataDir?: string;
  /**
   * Injectable Jev reranker — when omitted, resolved from a token
   * (TYPESAFE_API_KEY or <dataDir>/reranker.json); null/absent means opt-out
   * (zero network calls from search).
   */
  reranker?: Reranker;
}

/** Create and configure the MCP server with all tools registered. */
export async function createServer(options: ServerOptions = {}) {
  const dbPath = options.dbPath || DB_PATH;
  const ollamaHost = options.ollamaHost || OLLAMA_HOST;

  const server = new McpServer(
    { name: "project-brain", version: VERSION },
    { instructions: SERVER_INSTRUCTIONS }
  );

  const store = new LanceDbStore(dbPath);
  const embeddings = options.embeddings ?? await createEmbeddingClient(
    options.embedModel || process.env.BRAIN_EMBED_MODEL || undefined,
    { host: ollamaHost, autoPull: false }
  );

  const embeddingsFor = makeEmbeddingResolver({
    dbPath,
    host: ollamaHost,
    defaultClient: embeddings,
  });
  const queryLane = options.embeddings ? "bulk" : "interactive";
  const queryEmbeddingsFor = makeEmbeddingResolver({
    dbPath,
    host: ollamaHost,
    defaultClient: withLane(embeddings, { lane: queryLane, fallbackHost: ollamaHost }),
    lane: queryLane,
  });

  // Opt-in: resolves to undefined (no network, ever) unless a token is
  // configured via TYPESAFE_API_KEY or <dataDir>/reranker.json. The
  // source/path are threaded through for check_health's Jev status
  // discoverability rather than re-reading the token file there.
  const rerankerDataDir = options.dataDir ?? DATA_DIR;
  const rerankerResolution = options.reranker ? undefined : await createRerankerWithSource({ dataDir: rerankerDataDir });
  const reranker = options.reranker ?? rerankerResolution?.reranker ?? undefined;
  const rerankerTokenSource = rerankerResolution?.source;
  const rerankerTokenPath = rerankerResolution?.path;

  mkdirSync(dbPath, { recursive: true });
  // Structural graph lives at the PROJECT-LOCAL path (not the global data dir)
  // so the served tools query the same graph.db that runSync/the watcher write.
  const projectRoot = options.projectRoot || process.cwd();

  // A linked worktree with no `.project-brain/` of its own is the one case where
  // booting does active harm rather than nothing. The mkdirSync below creates the
  // directory and openGraphDb mints an EMPTY graph inside it, while resolveProjectId
  // falls back to the worktree's basename and so names an empty vector table too.
  // Every tool then answers "nothing found" where the truth is "never indexed" —
  // indistinguishable to a caller, and worse to an agent, which trusts it.
  const gitContext = detectGitContext(projectRoot);
  if (!gitContext.isMain && !existsSync(join(projectRoot, ".project-brain", "project.json"))) {
    throw new Error(
      `project-brain is not initialized in worktree "${gitContext.worktree}" (${projectRoot}). ` +
        "Serving it would answer every query from an empty index. " +
        "Run `project-brain init` there, then `project-brain sync`."
    );
  }

  const graphDir = join(projectRoot, ".project-brain");
  mkdirSync(graphDir, { recursive: true });
  const graphPath = join(graphDir, GRAPH_DB_FILE);
  // Pass the path so reads revalidate: this handle outlives any CLI
  // `reindex`/`init` that replaces the file underneath it.
  const graph = new GraphStore(openGraphDb(graphPath), graphPath);

  // Structural tools may target ANOTHER project by id. The graph is a
  // project-local file, so resolving one means going through the registry that
  // `init` writes: id → root → that root's graph.db. Opened lazily; a project
  // with no graph.db yet resolves to null, which the tools surface as
  // PROJECT_NOT_FOUND rather than an empty answer.
  //
  // Held in a BOUNDED cache that closes what it evicts, and returned so the
  // shutdown path can release the rest. `project` is an arbitrary string per
  // MCP call and this process is long-lived, so a plain Map meant one open
  // SQLite handle per project the session was ever asked about, kept until the
  // process died — the same growth LanceDbStore's TABLE_CACHE_MAX prevents for
  // its own handles.
  const ownProjectId = await resolveProjectId(projectRoot);
  const declaredProjectId = (await readDeclaredProjectId(projectRoot)) ?? undefined;
  const registryDir = options.dataDir ?? DATA_DIR;
  const foreignGraphs = new GraphCache<GraphStore>();
  const graphFor = async (project: string): Promise<GraphStore | null> => {
    if (project === ownProjectId) return graph;
    const cached = foreignGraphs.get(project);
    if (cached) return cached;
    const root = await lookupProjectRoot(registryDir, project);
    if (!root) return null;
    const opened = openProjectGraph(root);
    if (opened) foreignGraphs.set(project, opened);
    return opened;
  };

  // Capability-gated destructive confirmation via MCP elicitation (2026 spec).
  // getClientCapabilities() is only populated after initialization, so the
  // gate is evaluated per-call, not at startup.
  const confirmDestructive = async (message: string): Promise<boolean> => {
    const caps = server.server.getClientCapabilities();
    if (!caps?.elicitation) return true; // no capability → today's behavior
    const res = await server.server.elicitInput({
      message,
      requestedSchema: {
        type: "object",
        properties: { confirm: { type: "boolean", title: "Confirm deletion" } },
        required: ["confirm"],
      },
    });
    return res.action === "accept" && res.content?.confirm === true;
  };

  const deps: ToolDeps = {
    store, embeddings, embeddingsFor, queryEmbeddingsFor, graph, confirmDestructive, projectRoot, dbPath,
    ...(queryLane === "interactive"
      ? { probeInteractiveLane: (model: string) => probeInteractiveLane({ model, fallbackHost: ollamaHost }) }
      : {}),
    projectId: ownProjectId, declaredProjectId, graphFor, reranker, rerankerTokenSource, rerankerTokenPath,
    embedTurnsDataDir: registryDir,
  };

  // Register all tools
  registerSearch(server, deps);
  registerSearchCode(server, deps);
  registerIngest(server, deps);
  registerModules(server, deps);
  registerForget(server, deps);
  // Taken now, at startup: check_health compares the binary on disk against this moment.
  registerHealth(server, deps, installedVersionProbe());
  registerExpand(server, deps);
  registerFindSymbol(server, deps);
  registerCallgraph(server, deps);
  registerImpact(server, deps);
  registerTracePath(server, deps);
  registerRepoMap(server, deps);
  registerProjects(server, deps);
  registerAdr(server, deps);
  registerArchitecture(server, deps);
  registerSyncProject(server, deps);
  registerOkfCandidates(server, deps);
  registerOkfWrite(server, deps);
  const locateEnabled = featureEnabled("locate", registryDir);
  if (locateEnabled) registerLocate(server, deps, createLocateLlm());

  const toolNames = [
    "search_context",
    "search_code",
    "add_knowledge",
    "list_modules",
    "get_module",
    "delete_knowledge",
    "check_health",
    "expand_context",
    "find_symbol",
    "find_callers",
    "find_callees",
    "impact",
    "trace_path",
    "repo_map",
    "list_projects",
    "delete_project",
    "manage_adr",
    "get_architecture",
    "sync_project",
    "okf_candidates",
    "okf_write",
    ...(locateEnabled ? [LOCATE_TOOL_NAME] : []),
  ];

  // foreignGraphs is returned, not kept private: it holds live SQLite handles
  // the caller owns for the process lifetime and must release on shutdown.
  return { server, store, embeddings, embeddingsFor, graph, foreignGraphs, toolNames, instructions: SERVER_INSTRUCTIONS };
}
