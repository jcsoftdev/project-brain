import { runSync, resolveSyncModel, syncExitCode, syncOneRoot } from "./sync.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GRAPH_DB_FILE } from "../constants.js";
import { vacuumFile } from "../indexer/vacuum.js";
import { ManifestStore } from "../indexer/manifest-store.js";
import type { SyncProgress, SyncResult } from "./sync.js";
import type { Chunk, EmbeddingClient, VectorStore } from "../types.js";

export interface ReindexOptions {
  /** Absolute path to the project root. */
  root: string;
  /** Project identifier used as store namespace. */
  projectId: string;
  /** Injected store (for DI / testing). */
  store: VectorStore;
  /** Injected embedding client (for DI / testing). */
  embeddings: EmbeddingClient;
  /** Progress callback forwarded to runSync. */
  onProgress?: (p: SyncProgress) => void;
}

/**
 * Result of a reindex run. Identical shape to SyncResult since runReindex
 * delegates entirely to runSync — `skipped` is always 0 for reindex (full
 * re-scan, no skipping).
 */
export type ReindexResult = SyncResult;

/**
 * add_knowledge notes live in the same table as indexed chunks but come from no
 * file, so the table drop would lose them for good. They are re-embedded with
 * the reindex's client (the model may have changed); when that fails they are
 * written next to the manifest instead of being dropped.
 */
async function restoreKnowledge(options: {
  root: string;
  projectId: string;
  store: VectorStore;
  embeddings: EmbeddingClient;
  knowledge: Array<Omit<Chunk, "vector">>;
}): Promise<void> {
  const { root, projectId, store, embeddings, knowledge } = options;
  if (knowledge.length === 0) return;

  const vectors = await embeddings.embed(knowledge.map((k) => k.content)).catch(() => null);
  if (vectors && vectors.length === knowledge.length) {
    await store.upsert(projectId, knowledge.map((k, i) => ({ ...k, vector: vectors[i] })));
    return;
  }

  const dir = join(root, ".project-brain");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "knowledge-backup.json");
  await writeFile(path, JSON.stringify(knowledge, null, 2));
  console.warn(
    `[project-brain] could not re-embed ${knowledge.length} knowledge notes after reindex; saved them to ${path}`
  );
}

/**
 * Core reindex logic — DI-friendly.
 * Drops the project's vector table and clears the manifest so all files are
 * treated as new, then runs a full sync (which also reconciles the graph
 * against the walk). Equivalent to a "cold start" index.
 */
export async function runReindex(options: ReindexOptions): Promise<ReindexResult> {
  const { root, projectId, store, embeddings, onProgress } = options;

  // 1. Drop the vector table: the sync's deletion sweep is manifest-driven and
  //    the manifest is about to be emptied, so rows of files that left scope
  //    would otherwise survive. ensureTable in runSync recreates it with meta.
  const knowledge = (await store.listKnowledge?.(projectId)) ?? [];
  await store.deleteProject?.(projectId);

  // 2. Clear the manifest store so runSync treats all files as new, and give
  //    the freed pages back — a large clear leaves the file at its old size.
  const manifest = new ManifestStore(root);
  try {
    manifest.clear();
    manifest.vacuum();
  } finally {
    manifest.close();
  }

  // 3. Run a full sync — no files will be skipped (all hashes are cleared)
  const result = await runSync({ root, projectId, store, embeddings, onProgress });

  await restoreKnowledge({ root, projectId, store, embeddings, knowledge });

  vacuumFile(join(root, ".project-brain", GRAPH_DB_FILE));

  return result;
}

/** CLI entry point for the reindex command. */
export async function execute(args: string[]): Promise<void> {
  const { LanceDbStore } = await import("../store/lancedb.js");
  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");

  const root = args.find((a) => !a.startsWith("--")) ?? process.cwd();

  // Load project config
  const configPath = join(root, ".project-brain", "project.json");
  let projectId: string;
  try {
    const raw = await readFile(configPath, "utf-8");
    const config = JSON.parse(raw);
    projectId = config.projectId;
  } catch {
    console.error(
      "Error: project not initialized. Run `project-brain init` first."
    );
    process.exit(1);
  }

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

  const { DB_PATH, OLLAMA_HOST } = await import("../constants.js");
  const { createEmbeddingClient } = await import("../embeddings/factory.js");
  const { readTableMeta } = await import("../store/meta.js");
  const store = new LanceDbStore(DB_PATH);

  // Same precedence as sync.ts execute(): prefer the model the project's
  // index was already built with (stored table meta) over the registry
  // default, unless BRAIN_EMBED_MODEL explicitly overrides it.
  const storedMeta = await readTableMeta(DB_PATH, projectId);

  // Interactive model choice — reindex is a deliberate full rebuild, so a
  // TTY prompt makes sense here too (unlike sync, which runs unattended).
  // Defaults to the CURRENTLY stored model on Enter, not always option 1.
  const { promptEmbedModel, isOllamaAvailable } = await import("../embeddings/model-prompt.js");
  const choice = await promptEmbedModel({
    ollamaAvailable: await isOllamaAvailable(),
    currentModel: storedMeta?.model,
  });
  if (choice) process.env.BRAIN_EMBED_MODEL = choice;

  const embeddings = await createEmbeddingClient(resolveSyncModel({ envModel: process.env.BRAIN_EMBED_MODEL || undefined, storedMeta }), { host: OLLAMA_HOST, autoPull: true });

  console.log(`Re-indexing project: ${projectId} (full scan)\n`);

  const { makeProgressPrinter, formatDuration, formatModelLabel } = await import("../indexer/progress.js");
  const { onProgress, clear } = makeProgressPrinter();

  const { DATA_DIR } = await import("../constants.js");
  const { runWithEmbedLock, resolveEmbedLockWaitMs, formatWaitMessage, formatTimeoutMessage } = await import(
    "./embed-lock.js"
  );
  const waitMs = resolveEmbedLockWaitMs();
  let startedAt = Date.now();
  let result: ReindexResult | undefined;
  const outcome = await runWithEmbedLock({
    dataDir: DATA_DIR,
    root,
    coalesce: false,
    timeoutMs: waitMs,
    onWait: (holder) => console.log(formatWaitMessage(holder, waitMs)),
    run: async () => {
      startedAt = Date.now();
      result = await runReindex({ root, projectId, store, embeddings, onProgress });
      return 0;
    },
    runPending: (pending) => syncOneRoot(pending, true),
  });
  if (outcome.kind !== "ran" || result === undefined) {
    console.error(formatTimeoutMessage(outcome.kind === "ran" ? null : outcome.holder));
    process.exit(1);
  }

  clear();

  if (result.error) {
    // Total embed failure: do not report "Reindex complete." as success
    // (mirrors sync.ts's execute()).
    console.error(`\nError: ${result.error}`);
    process.exit(1);
  }

  console.log(`  Scanned:  ${result.scanned} files`);
  console.log(`  Ingested: ${result.ingested} files`);
  console.log(`  Model:    ${formatModelLabel(embeddings.model)}`);
  console.log(`  Duration: ${formatDuration(Date.now() - startedAt)}`);

  if (result.embedFailed > 0) {
    console.warn(`  Warning:  ${result.embedFailed} chunks failed to embed (partial failure — stored what succeeded).`);
    for (const source of result.embedFailedSources) console.warn(`            - ${source}`);
    console.log("\nReindex incomplete.");
    process.exit(syncExitCode(result));
  }

  console.log("\nReindex complete.");
}
