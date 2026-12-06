import { join } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { DEFAULT_BUNDLE_DIRNAME } from "../okf/init.js";
import { detectStack } from "../indexer/stack.js";
import { deriveProjectId, scopedProjectId } from "../indexer/project-id.js";
import { commitDistance, detectGitContext, listCheckouts, orderSeedSources, type SeedSource } from "../git/worktree.js";
import { installGitHook } from "../hooks/git.js";
import { upsertContextHook } from "../hooks/claude-settings.js";
import { writeProjectRules } from "../rules/project.js";
import { formatSectionWriteSummary, type SectionWriteSummary } from "../rules/section-marker.js";
import { detectModules, writeModuleStubs } from "../indexer/modules.js";
import { runReindex } from "./reindex.js";
import { runSync } from "./sync.js";
import type { VectorStore, EmbeddingClient } from "../types.js";
import type { ReindexResult } from "./reindex.js";
import type { SyncProgress } from "./sync.js";

const CONFIG_DIR = ".project-brain";
const CONFIG_FILE = "project.json";

export interface InitOptions {
  /** Absolute path to the project root to initialize. Defaults to cwd. */
  root?: string;
  /** Skip git hook installation (useful in tests / non-git repos). */
  skipGitHook?: boolean;
  /** Skip writing project rules into CLAUDE.md (useful in tests). */
  skipRules?: boolean;
  /** Skip the initial index pass (useful in tests / CI / offline envs). */
  skipIndex?: boolean;
  /** Seed a linked worktree's index and stop before embedding; the caller runs the sync in the background. */
  deferIndex?: boolean;
  /** Skip installing the .claude/settings.json UserPromptSubmit hook. */
  skipClaudeHook?: boolean;
  /** DI seam: inject fake store and embeddings for tests. */
  indexDeps?: { store: VectorStore; embeddings: EmbeddingClient };
  /** Global data dir holding the project id → root registry. Defaults to DATA_DIR. */
  dataDir?: string;
  /** Injectable for testing; defaults to DB_PATH, where the vector tables live. */
  dbPath?: string;
  /** Progress callback forwarded to runReindex. */
  onProgress?: (p: SyncProgress) => void;
  /** Directory holding `.claude.json` for the opt-in MCP prune. Defaults to the home directory. */
  claudeHome?: string;
  /** Test seam: the Jev request of the opt-in MCP prune. */
  jevFetch?: import("../typesafe/client.js").TypesafeFetchFn;
  /** Test seam: working directories of running Claude Code sessions, for the opt-in MCP prune. */
  claudeCwds?: import("../mcpprune/live.js").ClaudeCwdLister;
}

export interface InitResult {
  root: string;
  projectId: string;
  configPath: string;
  stackDetected: boolean;
  /** true iff runReindex completed without throwing */
  indexed: boolean;
  /** present iff indexed === false (and not skipIndex) */
  indexWarning?: string;
  /** present iff indexed === true */
  indexStats?: ReindexResult;
  /** Set when deferIndex stopped the run before embedding; the index is still to be synced. */
  indexDeferred?: true;
  /** What writeProjectRules changed in CLAUDE.md. Absent when skipRules is true or the write threw. */
  rulesSummary?: SectionWriteSummary;
  /** One line about the opt-in MCP prune; absent when it is off or changed nothing. */
  mcpPrune?: { line: string; failed?: true };
}

/**
 * Core init logic — testable with injectable options.
 * Idempotent: safe to run multiple times in the same project.
 */
/**
 * The id the base checkout's tables were created under. A recorded id wins over a derived
 * one (the same rule `worktreeStatus` follows): a checkout whose id differs from its remote's
 * name, such as a renamed repository, would otherwise look un-indexed, the seed would be
 * refused with "no-base-index", and every new worktree would re-embed the whole tree.
 */
export async function baseProjectId(mainRoot: string): Promise<string> {
  try {
    const parsed = JSON.parse(await readFile(join(mainRoot, CONFIG_DIR, "project.json"), "utf-8")) as { projectId?: unknown };
    if (typeof parsed.projectId === "string" && parsed.projectId.length > 0) return parsed.projectId;
  } catch {
    // not initialized: fall back to the derived id
  }
  return deriveProjectId(mainRoot);
}

const FULL_INDEX_WARNINGS = {
  "no-base-index": (mainRoot: string) =>
    `No indexed checkout of this repository to start from, so every file gets embedded (this can take several minutes). Run \`project-brain init\` in ${mainRoot} once and new worktrees will start from its index.`,
  "embedding-mismatch": () =>
    "The indexed checkouts of this repository use another embedding model, so every file gets embedded (this can take several minutes).",
} as const;

export async function seedSources(root: string, mainRoot: string): Promise<SeedSource[]> {
  const self = safeRealpath(root);
  const others = listCheckouts(root).filter((checkout) => safeRealpath(checkout.root) !== self);
  const sources = await Promise.all(
    others.map(async (checkout) => ({
      root: checkout.root,
      project: await baseProjectId(checkout.root),
      distance: checkout.head ? commitDistance(root, checkout.head, "HEAD") : null,
    })),
  );
  return orderSeedSources(sources, mainRoot);
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export async function runInit(options: InitOptions = {}): Promise<InitResult> {
  const root = options.root ?? process.cwd();
  const dotDir = join(root, CONFIG_DIR);
  const configPath = join(dotDir, CONFIG_FILE);

  // 1. Create .project-brain/ directory
  await mkdir(dotDir, { recursive: true });

  // 2. Read existing config (for idempotency — preserve projectId)
  let existingConfig: Record<string, unknown> = {};
  try {
    const raw = await readFile(configPath, "utf-8");
    existingConfig = JSON.parse(raw);
  } catch {
    // No existing config — fresh init
  }

  // 3. Derive project ID (stable: use existing one if present)
  //
  // In a linked worktree the id is namespaced by the worktree's directory name, which
  // is what gives that worktree its own vector table, its own graph and its own
  // registry entry. The main checkout keeps the bare id, so nothing existing moves.
  const gitContext = detectGitContext(root);
  const projectId =
    typeof existingConfig.projectId === "string" && existingConfig.projectId.length > 0
      ? existingConfig.projectId
      : scopedProjectId(await deriveProjectId(root), gitContext.worktree);

  // 4. Detect stack
  const stack = await detectStack(root);

  // 5. Write config
  const config = {
    projectId,
    root,
    // Recorded so `worktree prune` and any reader of project.json can tell a
    // throwaway worktree index from the durable main one without shelling out to git.
    worktree: gitContext.worktree,
    stack,
    initializedAt:
      typeof existingConfig.initializedAt === "string"
        ? existingConfig.initializedAt
        : new Date().toISOString(),
  };

  await writeFile(configPath, JSON.stringify(config, null, 2));

  // 5b. Record projectId → root globally. This is the only place both are
  // known together, and it is what lets the structural tools (whose graph is a
  // project-LOCAL file) resolve a project by id from any other root.
  // registerProject swallows its own failures — init must not depend on it.
  {
    const { DATA_DIR } = await import("../constants.js");
    const { registerProject } = await import("../store/project-registry.js");
    await registerProject(options.dataDir ?? DATA_DIR, projectId, root);
  }

  // 5c. Opt-in Jev assist: prune this project's MCP servers now, so its next session
  // starts without the ones it will not need. Bounded by the prune's own deadline;
  // never fails init.
  const mcpPrune = await pruneThisProject(root, options);

  // 6. Detect modules
  const modules = await detectModules(root);

  // 6b. Write module stubs (before index so the index pass includes them)
  if (modules.length > 0) {
    try {
      await writeModuleStubs(root, modules, { projectId });
    } catch {
      // Non-fatal
    }
  }

  // 7. Write project rules into CLAUDE.md unless skipped.
  //
  // The knowledge-bundle section is gated on the bundle EXISTING, so a re-run
  // of init on a project that has since gained one picks it up. On a first run
  // there is no bundle yet — `okf init` re-renders this file when it creates one.
  let rulesSummary: SectionWriteSummary | undefined;
  if (!options.skipRules) {
    try {
      const hasOkfBundle = existsSync(join(root, DEFAULT_BUNDLE_DIRNAME));
      rulesSummary = await writeProjectRules(root, { projectId, stack, modules, hasOkfBundle });
    } catch {
      // Non-fatal: rules writing should not block init
    }
  }

  // 8. Install git hook unless skipped
  if (!options.skipGitHook) {
    try {
      await installGitHook(root);
    } catch {
      // Non-fatal: project might not be a git repo
    }
  }

  // 8b. Install UserPromptSubmit hook in .claude/settings.json unless skipped
  if (!options.skipClaudeHook) {
    try {
      const claudeDir = join(root, ".claude");
      await mkdir(claudeDir, { recursive: true });

      const settingsPath = join(claudeDir, "settings.json");
      let existing: object | null = null;
      try {
        const raw = await readFile(settingsPath, "utf-8");
        existing = JSON.parse(raw) as object;
      } catch {
        // No existing file — start fresh
      }

      const merged = upsertContextHook(existing);
      await writeFile(settingsPath, JSON.stringify(merged, null, 2));
      console.log("Installed project-brain context hook in .claude/settings.json");
    } catch {
      // Non-fatal: don't block init if hook installation fails
    }
  }

  // 9. Initial index pass unless skipped
  let indexed = false;
  let indexWarning: string | undefined;
  let indexStats: ReindexResult | undefined;
  let indexDeferred = false;

  if (!options.skipIndex) {
    try {
      let store: VectorStore;
      let embeddings: EmbeddingClient;

      if (options.indexDeps) {
        store = options.indexDeps.store;
        embeddings = options.indexDeps.embeddings;
      } else {
        // Dynamic import to keep static import graph lean (same pattern as reindex.execute)
        const { LanceDbStore } = await import("../store/lancedb.js");
        const { createEmbeddingClient } = await import("../embeddings/factory.js");
        const { DB_PATH, OLLAMA_HOST } = await import("../constants.js");
        store = new LanceDbStore(DB_PATH);
        embeddings = await createEmbeddingClient(process.env.BRAIN_EMBED_MODEL || undefined, { host: OLLAMA_HOST, autoPull: true });
      }

      // A linked worktree starts from the index of another checkout of the same
      // repository rather than from nothing, which turns the first pass into the
      // incremental branch below: seeding writes the manifest, so `alreadyIndexed`
      // becomes true and sync re-hashes instead of re-embedding. A failed seed only
      // costs the full index it would have avoided, so it warns and never aborts.
      if (!gitContext.isMain && !options.indexDeps) {
        try {
          const { seedFromCheckouts } = await import("../store/worktree-seed.js");
          const { DB_PATH } = await import("../constants.js");

          const outcome = await seedFromCheckouts({
            dbPath: options.dbPath ?? DB_PATH,
            sources: await seedSources(root, gitContext.mainRoot),
            worktreeRoot: root,
            worktreeProject: projectId,
            isMain: false,
            target: { model: embeddings.model, dim: embeddings.dim },
            verify: async (project) => (await store.countChunks(project)) > 0,
          });
          if (outcome.seeded) {
            console.log(`Seeded this worktree's index from ${outcome.from} — syncing the difference.`);
          } else if (outcome.reason in FULL_INDEX_WARNINGS) {
            console.log(FULL_INDEX_WARNINGS[outcome.reason as keyof typeof FULL_INDEX_WARNINGS](gitContext.mainRoot));
          }
        } catch {
          // Non-fatal: fall through to a normal index.
        }
      }

      // A deferred index stops after the seed: the caller embeds the rest in the background.
      if (options.deferIndex) {
        indexDeferred = true;
      } else {
        // If already indexed (manifest exists), use incremental sync — not full
        // reindex. Checks for the SQLite manifest store (manifest.db) — the
        // legacy hashes.json is migrated into it on first ManifestStore open,
        // so a fresh project has neither file, and a previously-indexed one
        // (pre- or post-migration) has at least one of them.
        const manifestDbPath = join(root, CONFIG_DIR, "manifest.db");
        const legacyManifestPath = join(root, CONFIG_DIR, "hashes.json");
        let alreadyIndexed = false;
        try { await readFile(manifestDbPath); alreadyIndexed = true; } catch {}
        if (!alreadyIndexed) {
          try { await readFile(legacyManifestPath, "utf-8"); alreadyIndexed = true; } catch {}
        }

        const index = () =>
          alreadyIndexed
            ? runSync({ root, projectId, store, embeddings, onProgress: options.onProgress })
            : runReindex({ root, projectId, store, embeddings, onProgress: options.onProgress });

        if (options.indexDeps) {
          indexStats = await index();
        } else {
          // One embedding run per machine — see embed-lock.ts. Injected deps
          // (tests) never touch the real Ollama, so they skip the machine lock.
          const { DATA_DIR } = await import("../constants.js");
          const { runWithEmbedLock, resolveEmbedLockWaitMs, formatWaitMessage, formatTimeoutMessage } = await import(
            "./embed-lock.js"
          );
          const { syncOneRoot } = await import("./sync.js");
          const waitMs = resolveEmbedLockWaitMs();
          const outcome = await runWithEmbedLock({
            dataDir: options.dataDir ?? DATA_DIR,
            root,
            coalesce: false,
            timeoutMs: waitMs,
            onWait: (holder) => console.log(formatWaitMessage(holder, waitMs)),
            run: async () => {
              indexStats = await index();
              return 0;
            },
            runPending: (pending) => syncOneRoot(pending, true),
          });
          if (outcome.kind !== "ran") throw new Error(formatTimeoutMessage(outcome.holder).replace(/^Error: /, ""));
        }
        indexed = true;
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      indexWarning = msg || "index step failed";
      indexed = false;
    }
  }

  return {
    root,
    projectId,
    configPath,
    stackDetected: stack.languages.length > 0,
    indexed,
    indexWarning,
    indexStats,
    ...(indexDeferred ? { indexDeferred: true as const } : {}),
    ...(rulesSummary ? { rulesSummary } : {}),
    ...(mcpPrune ? { mcpPrune } : {}),
  };
}

/** The opt-in MCP prune for `root`'s repo; nothing at all when the opt-in is off. Never throws. */
async function pruneThisProject(root: string, options: InitOptions): Promise<InitResult["mcpPrune"]> {
  try {
    const { DATA_DIR } = await import("../constants.js");
    const { autoPrune } = await import("../mcpprune/auto.js");
    const r = await autoPrune({ root, dataDir: options.dataDir ?? DATA_DIR, home: options.claudeHome, fetchFn: options.jevFetch, listCwds: options.claudeCwds });
    if (!r.ran) return undefined;
    if (r.error) return { line: `MCP prune skipped: ${r.error}`, failed: true };
    if (r.added.length === 0) return undefined;
    const names = [...new Set(r.added.map((e) => e.name))].join(", ");
    return { line: `MCP:        disabled ${names} for the next session (undo: project-brain mcp prune --revert)` };
  } catch (e) {
    return { line: `MCP prune skipped: ${e instanceof Error ? e.message : String(e)}`, failed: true };
  }
}

/** CLI entry point for the init command. */
export async function execute(args: string[]): Promise<void> {
  const skipIndex = args.includes("--skip-index");
  const skipClaudeHook = args.includes("--no-hook");
  const root = args.find((a) => !a.startsWith("--")) ?? process.cwd();

  if (!process.env.BRAIN_EMBED_MODEL) {
    if (args.includes("--no-embed")) {
      process.env.BRAIN_EMBED_MODEL = "none";
    } else {
      const embedModelFlag = args.find((a) => a.startsWith("--embed-model="));
      if (embedModelFlag) {
        process.env.BRAIN_EMBED_MODEL = embedModelFlag.slice("--embed-model=".length);
      }
    }
  }

  // Interactive model choice — only when we're about to actually index
  // (skipIndex means nothing gets persisted this run) and stdin is a TTY.
  // promptEmbedModel itself no-ops if BRAIN_EMBED_MODEL is already set
  // (from a flag above, or the caller's environment).
  if (!skipIndex) {
    const { promptEmbedModel, isOllamaAvailable } = await import("../embeddings/model-prompt.js");
    const choice = await promptEmbedModel({ ollamaAvailable: await isOllamaAvailable() });
    if (choice) process.env.BRAIN_EMBED_MODEL = choice;
  }

  console.log(`Initializing project-brain in: ${root}\n`);

  const { makeProgressPrinter } = await import("../indexer/progress.js");
  const { onProgress, clear } = makeProgressPrinter();

  const result = await runInit({ root, skipIndex, skipClaudeHook, onProgress });

  clear();
  console.log(`Project ID: ${result.projectId}`);
  console.log(`Config:     ${result.configPath}`);
  console.log(
    `Stack:      ${result.stackDetected ? "detected" : "not detected (add a manifest file)"}`
  );

  if (result.indexed) {
    console.log(`Indexed:    ${result.indexStats?.ingested ?? 0} files`);
  } else if (result.indexWarning) {
    console.log(`[warning] Initial index skipped: ${result.indexWarning}`);
  } else {
    console.log(
      `Indexed:    skipped (run \`project-brain sync\` once Ollama is available)`
    );
  }

  // T6: report the CLAUDE.md rewrite instead of leaving it silent.
  if (result.rulesSummary) console.log(formatSectionWriteSummary(result.rulesSummary));
  if (result.mcpPrune) {
    const dim = result.mcpPrune.failed && process.stdout.isTTY;
    console.log(dim ? `\x1b[2m${result.mcpPrune.line}\x1b[22m` : result.mcpPrune.line);
  }

  console.log("\nInitialization complete. Run `project-brain sync` to index files.");
}
