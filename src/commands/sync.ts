import { isAbsolute, join, relative } from "node:path";
import { readFile, readdir, mkdir } from "node:fs/promises";
import { isAlwaysIgnored } from "../indexer/always-ignore.js";
import type { Dirent } from "node:fs";
import { computeHash } from "../indexer/hash.js";
import { chunkContent } from "../indexer/parser.js";
import {
  shouldIgnore,
  loadPatterns,
  loadPatternsFor,
  isIgnoredWithAncestors,
} from "../indexer/gitignore.js";
import { isLinkedWorktreeRoot, isInsideNestedWorktree } from "../indexer/worktree-boundary.js";
import { readIndexableText, isDocExtension } from "../indexer/extract-text.js";
import {
  WATCHER_ALWAYS_IGNORE,
  GRAPH_DB_FILE,
  OLLAMA_HOST,
  EMBEDDING_MODEL,
  MAX_TEXT_FILE_BYTES,
  MAX_DOC_FILE_BYTES,
  SYNC_WINDOW_FILES,
} from "../constants.js";
import { mapLimit } from "../indexer/concurrency.js";
import type { EmbeddingClient, VectorStore, Chunk, TableMeta } from "../types.js";
import { WasmParser, getSharedWasmParser } from "../parser/wasm.js";
import { extract, extractBoundaries } from "../parser/extract.js";
import { ParserPool, POOL_MIN_FILES } from "../parser/pool.js";
import { GraphStore } from "../graph/store.js";
import { openGraphDb } from "../graph/db.js";
import { ManifestStore } from "../indexer/manifest-store.js";
import { detectEmbedTuning, type EmbedTuning } from "../embeddings/auto-tune.js";
import { rescueEmbedPass } from "../embeddings/rescue.js";
import { routeOkfFile, DEFAULT_OKF_DIR } from "../okf/route.js";

export interface ManifestEntry {
  hash: string;
  mtime: number;
  /** Per-chunk content hashes keyed by chunk id. Absent in old-format manifests. */
  chunks?: Record<string, string>;
}
export type Manifest = Record<string, ManifestEntry>;

export interface SyncProgress {
  phase: "scanning" | "reading" | "embedding" | "storing";
  current: number;
  total: number;
}

export interface SyncOptions {
  /** Absolute path to the project root. */
  root: string;
  /** Project identifier used as store namespace. */
  projectId: string;
  /** Injected store (for DI / testing). */
  store: VectorStore;
  /** Injected embedding client (for DI / testing). */
  embeddings: EmbeddingClient;
  /** Only process files listed here (used by --changed-only flag). */
  changedFiles?: string[];
  /** Progress callback fired at each phase checkpoint. */
  onProgress?: (p: SyncProgress) => void;
  /**
   * Injected structural graph. When provided, runSync USES this shared
   * connection and does NOT open or close one (the caller owns its lifecycle —
   * e.g. the long-lived MCP server). When omitted, runSync opens an ephemeral
   * graph at .project-brain/graph.db and closes it before returning.
   */
  graph?: GraphStore;
  /** When present, infra-level setup failures (e.g. parser init) are recorded for `project-brain health`. */
  dbPath?: string;
  /**
   * Repo-relative location of the OKF knowledge bundle. Files under it are
   * indexed as curated concepts instead of raw markdown. Defaults to "okf".
   */
  okfDir?: string;
  /**
   * How many files may be in flight at once. Defaults to SYNC_WINDOW_FILES.
   * Lower it to assert the bound in tests without writing a repo-sized fixture.
   */
  windowFiles?: number;
  /**
   * Injectable sleep for the final rescue pass's exponential backoff — the
   * seam src/embeddings/rescue.ts already documents, wired through so a test
   * covering embed failures does not have to wait out real seconds of it.
   */
  rescueSleeps?: (ms: number) => Promise<void>;
}

/** Resolved embedding batch/concurrency configuration for a sync run. */
export interface EmbedConfig {
  batchSize: number;
  concurrency: number;
}

const DEFAULT_EMBED_BATCH_SIZE = 64;
const DEFAULT_EMBED_CONCURRENCY = 1;
const MIN_EMBED_BATCH_SIZE = 1;
const MAX_EMBED_BATCH_SIZE = 512;
const MIN_EMBED_CONCURRENCY = 1;
const MAX_EMBED_CONCURRENCY = 16;

/** Parse a positive-integer env override, clamped to [min, max]. Falls back to `fallback` with a warning on non-numeric/empty/non-integer input. */
function parseEnvInt(raw: string | undefined, name: string, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) {
    console.warn(`[sync] ignoring invalid ${name}=${JSON.stringify(raw)} (must be an integer); using default ${fallback}`);
    return fallback;
  }
  return Math.min(max, Math.max(min, n));
}

/**
 * Resolve EMBED_BATCH_SIZE / EMBED_CONCURRENCY from env, with defaults
 * unchanged (64 / 3) and sane clamping. Pure/DI-friendly: pass an env map in
 * tests, defaults to `process.env` for real runs.
 */
export function resolveEmbedConfig(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): EmbedConfig {
  return {
    batchSize: parseEnvInt(
      env.BRAIN_EMBED_BATCH_SIZE,
      "BRAIN_EMBED_BATCH_SIZE",
      DEFAULT_EMBED_BATCH_SIZE,
      MIN_EMBED_BATCH_SIZE,
      MAX_EMBED_BATCH_SIZE
    ),
    concurrency: parseEnvInt(
      env.BRAIN_EMBED_CONCURRENCY,
      "BRAIN_EMBED_CONCURRENCY",
      DEFAULT_EMBED_CONCURRENCY,
      MIN_EMBED_CONCURRENCY,
      MAX_EMBED_CONCURRENCY
    ),
  };
}

/** True when the raw env value is present and non-blank (same "set" test parseEnvInt uses to skip its fallback). */
function isEnvSet(raw: string | undefined): boolean {
  return raw !== undefined && raw.trim() !== "";
}

/**
 * Async variant of resolveEmbedConfig: env > runtime auto-detect > static
 * defaults. Env vars ALWAYS win when set — zero behavior change for users
 * who tune manually. Only when a knob is NOT set does auto-detection (or,
 * failing that, the static default) fill it in.
 *
 * When BOTH env vars are set, detection is skipped entirely (no probe) —
 * this keeps `sync` fast and network-free for the common pinned-config case.
 *
 * `detect` is injectable for tests; defaults to the real Ollama-probing
 * `detectEmbedTuning`.
 */
export async function resolveEmbedConfigAsync(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  host: string,
  embedModel: string,
  detect: (host: string, embedModel: string) => Promise<EmbedTuning> = detectEmbedTuning
): Promise<EmbedConfig> {
  const batchSizeSet = isEnvSet(env.BRAIN_EMBED_BATCH_SIZE);
  const concurrencySet = isEnvSet(env.BRAIN_EMBED_CONCURRENCY);

  // Both pinned — skip the Ollama probe entirely, no runtime detection needed.
  if (batchSizeSet && concurrencySet) {
    return resolveEmbedConfig(env);
  }

  const tuning = await detect(host, embedModel);
  const envConfig = resolveEmbedConfig(env);

  const batchSize = batchSizeSet ? envConfig.batchSize : tuning.batchSize;
  const concurrency = concurrencySet ? envConfig.concurrency : tuning.concurrency;

  // Users must be able to see WHY their sync is faster/slower than expected.
  console.log(`[sync] auto-tuned embed config: concurrency=${concurrency} batchSize=${batchSize} (${tuning.reason})`);

  return { batchSize, concurrency };
}

/** Inputs for resolving which embedding model key a sync/reindex run should use. */
export interface ResolveSyncModelOptions {
  /** BRAIN_EMBED_MODEL env override, if set. Wins unconditionally — this is the documented model-switch path. */
  envModel: string | undefined;
  /** The project's stored table meta (readTableMeta result), or null when the project has no index yet. */
  storedMeta: TableMeta | null;
}

/**
 * Resolve the embedding model key to pass to createEmbeddingClient for a
 * sync/reindex run, in precedence order:
 *   1. Explicit env override (envModel) — deliberate model switch, always wins.
 *   2. The project's stored table meta model — an already-indexed project must
 *      keep using the model it was built with, not the registry default.
 *   3. undefined — no env, no stored meta (fresh project) — the registry
 *      default (DEFAULT_MODEL_KEY) applies downstream in createEmbeddingClient.
 *
 * Pure: no process.env / fs reads here — both inputs are injected by the caller.
 */
export function resolveSyncModel(options: ResolveSyncModelOptions): string | undefined {
  const { envModel, storedMeta } = options;
  if (envModel) return envModel;
  if (storedMeta) return storedMeta.model;
  return undefined;
}

export interface SyncResult {
  /** Files indexed this run. */
  ingested: number;
  /** Files skipped due to unchanged content hash. */
  skipped: number;
  /**
   * Files scanned but never offered to the indexer: unreadable (stat threw),
   * larger than the size ceiling for their kind, or content that is not
   * indexable text (binary sniff, or a doc whose extraction failed).
   *
   * Distinct from `skipped`, which means "already indexed and unchanged".
   * These previously incremented no counter at all, so `scanned` did not
   * reconcile and silently dropped source files looked like a clean run —
   * the same class of failure as the always-ignore substring bug, which hid
   * 76 real files behind totals that appeared healthy.
   *
   * ingested + skipped + excluded === scanned.
   */
  excluded: number;
  /** Relative path of every file counted in `excluded`. Empty when it is 0. */
  excludedSources: string[];
  /** Files deleted from the store (source removed from disk). */
  deleted: number;
  /** Total files scanned. */
  scanned: number;
  /**
   * Number of text chunks that failed to embed (null returned by embed client).
   * 0 means all embeds succeeded (or there was nothing to embed).
   */
  embedFailed: number;
  /**
   * "source:startLine-endLine" for every chunk still null after the full
   * retry ladder (concurrent -> sequential -> one-by-one rescue) — lets the
   * user find and fix the actual chunk instead of just seeing a count.
   * Empty when embedFailed is 0.
   */
  embedFailedSources: string[];
  /**
   * Set when ALL embeds failed (total embed failure, nothing stored).
   * Undefined on success or partial failure.
   */
  error?: string;
}

/**
 * Exit code contract for sync/reindex CLIs: any unembedded chunk is a
 * failure (exit 1), not a warning. Automation (CI, git hooks) must be able
 * to detect a partial index without parsing stderr.
 */
export function syncExitCode(result: Pick<SyncResult, "error" | "embedFailed">): number {
  return result.error || result.embedFailed > 0 ? 1 : 0;
}

/** Recursively list all files under a directory, skipping ignored ones. */
async function listAllFiles(
  dir: string,
  root: string,
  gitignorePatterns: string[]
): Promise<string[]> {
  const results: string[] = [];

  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }

  // A linked worktree nested in the checkout is another branch's copy of the
  // whole repository, with its own index. Checked here, where the entries are
  // already listed, so an ordinary directory costs no extra syscall.
  if (
    dir !== root &&
    entries.some((e) => e.name === ".git" && e.isFile()) &&
    (await isLinkedWorktreeRoot(dir))
  ) {
    return results;
  }

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    const relPath = fullPath.slice(root.length + 1).replace(/\\/g, "/");

    // Security (S2): skip symlinks explicitly before any other check.
    //
    // On all POSIX platforms (and Bun), Dirent.isFile() / Dirent.isDirectory()
    // describe the *symlink itself*, not the target — so a symlink already
    // falls through both branches below without this guard. We add the
    // explicit check so the safety is intentional, documented, and not an
    // accidental side-effect of the isFile/isDirectory branches.
    //
    // Reason we skip rather than resolving realpath: a symlink whose target
    // lies outside the project root could pull arbitrary files into the index
    // (credentials, system files, other projects). Skipping is always safe;
    // any file that should be indexed is a real file, not a symlink.
    if (entry.isSymbolicLink()) continue;

    // Apply always-ignore rules. Segment-bounded: a raw substring test drops
    // real files whose names merely begin with an ignored directory name
    // (`target/` removed `config/targets.js`; `build/` removed `builds/**`).
    if (isAlwaysIgnored(relPath)) continue;

    // Apply .gitignore rules
    if (shouldIgnore(relPath, gitignorePatterns)) continue;

    if (entry.isDirectory()) {
      const sub = await listAllFiles(fullPath, root, gitignorePatterns);
      results.push(...sub);
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }

  return results;
}

/**
 * Apply the full walk's exclusion rules to an explicit file list — the
 * watcher's changed paths — and return the absolute paths that survive.
 *
 * The incremental path used to index whatever it was handed. The MCP server's
 * recursive watcher on a checkout reports every write below it, including the
 * agent worktrees under `.claude/worktrees/`, so each file an agent touched in
 * its worktree landed in the PARENT checkout's index as
 * `.claude/worktrees/<name>/<path>` — and gitignored files the same way.
 * Only the .gitignore files on each path's ancestor chain are read, never the
 * whole tree, so a watcher save stays cheap.
 */
async function filterChangedFiles(root: string, changedFiles: string[]): Promise<string[]> {
  const candidates = changedFiles
    .map((f) => (isAbsolute(f) ? f : join(root, f)))
    .map((abs) => ({ abs, relPath: relative(root, abs).replace(/\\/g, "/") }))
    .filter(
      ({ relPath }) =>
        relPath !== "" && relPath !== ".." && !relPath.startsWith("../") && !isAbsolute(relPath)
    );
  const patterns = await loadPatternsFor(
    root,
    candidates.map((c) => c.relPath)
  );
  const worktreeCache = new Map<string, boolean>();
  const symlinkCache = new Map<string, boolean>();
  const kept: string[] = [];
  for (const { abs, relPath } of candidates) {
    if (isAlwaysIgnored(relPath) || isIgnoredWithAncestors(relPath, patterns)) continue;
    if (await crossesSymlink(root, relPath, symlinkCache)) continue;
    if (await isInsideNestedWorktree(root, relPath, worktreeCache)) continue;
    kept.push(abs);
  }
  return kept;
}

/**
 * Whether the file or any directory between it and `root` is a symlink — the
 * same rule the full walk enforces (security S2 in `listAllFiles`): a symlink
 * may point outside the project, so its target is never indexed. A path that
 * no longer exists passes, so the read phase still counts it as excluded.
 */
async function crossesSymlink(
  root: string,
  relPath: string,
  cache: Map<string, boolean>
): Promise<boolean> {
  const { lstat } = await import("node:fs/promises");
  const segments = relPath.split("/");
  for (let depth = 1; depth <= segments.length; depth++) {
    const prefix = segments.slice(0, depth).join("/");
    let isLink = cache.get(prefix);
    if (isLink === undefined) {
      try {
        isLink = (await lstat(join(root, prefix))).isSymbolicLink();
      } catch {
        isLink = false;
      }
      cache.set(prefix, isLink);
    }
    if (isLink) return true;
  }
  return false;
}

/**
 * Core sync logic — DI-friendly.
 * Scans the project, ingests new/changed files, skips unchanged ones.
 */
export async function runSync(options: SyncOptions): Promise<SyncResult> {
  const { root, projectId, store, embeddings, onProgress, dbPath } = options;
  const okfDir = options.okfDir ?? DEFAULT_OKF_DIR;

  // Structural graph: one WasmParser + one GraphStore per run.
  // When the caller injects a graph (e.g. the long-lived MCP server's shared
  // connection) we USE it and do NOT open/close one — the caller owns its
  // lifecycle. Otherwise we open an ephemeral graph and close it in finally.
  const configDir = join(root, ".project-brain");
  const ownsGraph = !options.graph;
  // Ensure .project-brain/ exists before opening SQLite (may not exist in fresh projects).
  await mkdir(configDir, { recursive: true });
  const graph =
    options.graph ?? new GraphStore(openGraphDb(join(configDir, GRAPH_DB_FILE)));
  // Structural extraction is best-effort: if the WASM parser cannot initialise
  // (e.g. grammar assets missing in an exotic runtime), skip structural work
  // rather than crashing the whole indexer. parseFile is guarded on `parser` below.
  // Construction+init is deferred until AFTER the pool-eligibility gate below
  // (once `filePaths` is known) — when the worker pool takes over, the
  // sequential in-process parser is never needed, so building it eagerly here
  // would be wasted initialisation.
  let parser: WasmParser | null = null;
  // Worker pool for parallel structural parsing on large syncs. Declared here
  // (outside the `try` below) so the sibling `finally` block can dispose it.
  // Assigned inside `try` once `filePaths` — and thus the candidate count — is
  // known. Stays null for small syncs, which fall back to the sequential
  // in-process `parser` above.
  let pool: ParserPool | null = null;
  // SQLite manifest store — always owned by runSync (never injected), closed
  // in the sibling `finally` block below. Declared outside `try` so `finally`
  // can close it even when something inside `try` throws after assignment.
  let manifest: ManifestStore | null = null;

  try {
    const warmedExts = new Set<string>();

    // 1. Open the SQLite manifest store (migrates any legacy hashes.json in
    // its constructor). Replaces the old load-all-JSON-into-memory step —
    // reads below are point lookups (manifest.getEntry), not an in-memory
    // object built from a single monolithic parse.
    manifest = new ManifestStore(root);
    // `const` alias so closures below (flushStore, the Phase A read-batch
    // callback) keep the narrowed non-null type — TS widens captured `let`s
    // back to `T | null` inside closures since it can't prove they're never
    // reassigned before the closure runs.
    const manifestStore = manifest;
    // R2: capture the pre-run path set BEFORE any manifest write this run —
    // the deletion sweep below (full-walk only) must compare against this
    // snapshot, never a live listPaths() call that could already reflect
    // writes made earlier in this same run.
    const priorPaths = new Set(manifestStore.listPaths());

    // 2. Ensure table exists (pass model+dim so metadata is stored correctly)
    const tableMeta = embeddings.model
      ? { model: embeddings.model, dim: embeddings.dim }
      : undefined;
    await store.ensureTable(projectId, tableMeta);

    // The manifest records what was written, not what the table still holds. The
    // table can be dropped or recreated underneath it — ensureTable on a dim change,
    // delete_project, prune, a wiped data dir — and hash-gating would then skip every
    // unchanged file forever. While the two agree, rows never undercount manifest
    // chunks (chunk ids are unique per source; add_knowledge notes only add rows).
    const manifestChunks = manifestStore.countChunks();
    const storeRows = await store.countChunks(projectId);
    const storeDesynced = storeRows < manifestChunks;
    if (storeDesynced) {
      process.stderr.write(
        `[project-brain] vector store out of sync with manifest for '${projectId}' ` +
          `(${storeRows} rows, manifest expects ${manifestChunks}); re-adding every file.\n`
      );
      manifestStore.clear();
    }
    // A repair has to see the whole tree, so it overrides the watcher's changed-file list.
    const changedFiles = storeDesynced ? undefined : options.changedFiles;

    // 3. Collect files to process
    onProgress?.({ phase: "scanning", current: 0, total: 0 });
    let filePaths: string[];
    if (changedFiles && changedFiles.length > 0) {
      filePaths = await filterChangedFiles(root, changedFiles);
    } else {
      const gitignorePatterns = await loadPatterns(root);
      filePaths = await listAllFiles(root, root, gitignorePatterns);
    }
    onProgress?.({ phase: "scanning", current: filePaths.length, total: filePaths.length });

    // Only worth spawning worker threads when there are enough files that
    // parallel parsing outweighs thread-startup overhead. Below the
    // threshold, `pool` stays null and Phase A falls back to the existing
    // sequential in-process `parser` (constructed above, unconditionally).
    // Pool size must be a positive integer — Math.max(1, ...) guards against a
    // 1-2 core host producing 0/negative (which would hang the pool forever).
    pool = ownsGraph && filePaths.length >= POOL_MIN_FILES ? new ParserPool(
      Math.max(1, (await import("node:os")).cpus().length - 2)
    ) : null;

    // Only construct+init the sequential WasmParser when the pool is NOT
    // taking over — it would sit initialised and unused on the pool path.
    if (!pool) {
      try {
        parser = ownsGraph ? new WasmParser() : await getSharedWasmParser();
        if (ownsGraph) await parser.init();
        if (dbPath) {
          const { clearLastError } = await import("../store/error-state.js");
          await clearLastError(dbPath, projectId, "sync-parser-init");
        }
      } catch (err) {
        parser = null;
        if (dbPath) {
          const { writeLastError } = await import("../store/error-state.js");
          await writeLastError(dbPath, projectId, "sync-parser-init", err);
        }
      }
    }

    let ingested = 0;
    let skipped = 0;
    // Files the walker scanned but no gate let through: unreadable (stat
    // threw), over the size ceiling, or content that is not indexable text
    // (binary sniff, failed doc extraction). Counted separately from
    // `skipped`, which means "already up to date" — conflating the two would
    // report dropped source files as healthy no-ops.
    let excluded = 0;
    const excludedSources: string[] = [];

    // Pipeline: read all files → embed in large batches → store per mini-wave.
    // mtime fast-path: stat() is ~10x cheaper than file.text() + hash.
    // EMBED_BATCH_SIZE=200: fewer HTTP round-trips to Ollama.
    // SAVE_EVERY=10: batchReplace every 10 files → continuous progress.
    const READ_CONCURRENCY = 20;
    // resolveEmbedConfigAsync: env > runtime auto-detect > static defaults.
    // The host/model here are only used for the (fail-open, 500ms-capped)
    // Ollama /api/ps contention probe when a knob is not pinned via env —
    // they do not affect which embeddings client is used for the actual run.
    // Lexical-only mode (embeddings.model === "none", src/embeddings/null.ts):
    // no real embed calls happen below, so batch/concurrency tuning is
    // irrelevant — skip the Ollama /api/ps auto-tune probe entirely (avoids
    // a pointless network call and a confusing "auto-tuned embed config"
    // log line for a run that embeds nothing for real).
    const { batchSize: EMBED_BATCH_SIZE, concurrency: EMBED_CONCURRENCY } =
      embeddings.model === "none"
        ? { batchSize: 1, concurrency: 1 }
        : await resolveEmbedConfigAsync(process.env, OLLAMA_HOST, embeddings.model ?? EMBEDDING_MODEL);
    const SAVE_EVERY = 10;

    type FileEntry = { relPath: string; hash: string; mtime: number; rawChunks: ReturnType<typeof chunkContent> };

    let totalChanged = 0;
    let readDone = 0;
    const { stat } = await import("node:fs/promises");

    // Everything below runs per WINDOW of files rather than once over the whole
    // repo. A window's file contents, chunk texts, reused vectors and freshly
    // embedded vectors are live together and released when the window is
    // stored, so peak memory tracks the window size instead of the repository
    // size. Before this, nothing was stored until the LAST chunk of the run had
    // embedded, which forced the entire run to stay resident — invisible in a
    // CLI process that exits, permanent in the MCP server, where `sync_project`
    // runs a full walk in-process.
    const windowFiles = Math.max(1, options.windowFiles ?? SYNC_WINDOW_FILES);

    // State that must OUTLIVE a window. Kept deliberately small: counters, and
    // strings for work that can only be done once every file has been seen.
    let embedFailed = 0;
    /** Chunk texts handed to the embedder across the whole run — only the
     * count survives, so total-failure stays a whole-run verdict. */
    let totalTextsToEmbed = 0;
    /** Relative paths of every file changed this run. Edge resolution needs all
     * of them AFTER every window has written its symbols (see below), and the
     * dangling-edge prune needs to know whether anything changed at all. */
    const changedRelPaths: string[] = [];
    /** "source:startLine-endLine" per chunk still null after the retry ladder,
     * accumulated per window because the arrays holding them are released. */
    const embedFailedSources: string[] = [];

    /**
     * Read, embed and store ONE window, start to finish. Everything it
     * allocates is unreachable once it returns; only the counters and path
     * strings declared above survive.
     */
    async function processWindow(windowFilePaths: string[]): Promise<void> {
    // Phase A: stat first (mtime fast-path), read only if mtime changed
    const pendingEntries: FileEntry[] = [];

    for (let i = 0; i < windowFilePaths.length; i += READ_CONCURRENCY) {
      const batch = windowFilePaths.slice(i, i + READ_CONCURRENCY);
      const results = await Promise.all(
        batch.map(async (filePath) => {
          // Normalize backslashes (Windows watcher delivers `\` paths) so graph
          // files.path + manifest keys match the forward-slash keys used by the
          // full-walk path (listAllFiles). Otherwise dedupe breaks on Windows.
          // Computed BEFORE the stat so an unreadable file can still be named
          // in excludedSources rather than vanishing as an anonymous drop.
          const relPath = (filePath.startsWith(root + "/")
            ? filePath.slice(root.length + 1) : filePath).replace(/\\/g, "/");

          // Fast path: check mtime via stat (no content read)
          let mtime = 0;
          let size = 0;
          try {
            const s = await stat(filePath);
            size = s.size;
            mtime = s.mtimeMs;
          } catch { return { excluded: relPath } as const; }

          // Extension must be known BEFORE the size gate below: doc formats
          // (pdf/docx/xlsx) get the more generous MAX_DOC_FILE_BYTES ceiling
          // (their extracted text is far smaller than their raw on-disk
          // size) instead of the tighter MAX_TEXT_FILE_BYTES applied to
          // ordinary code/text. Dot-less filenames (e.g. "Makefile") have no
          // extension → "".
          const dotIdx = relPath.lastIndexOf(".");
          const ext = dotIdx < 0 ? "" : relPath.slice(dotIdx);
          const sizeCeiling = isDocExtension(ext) ? MAX_DOC_FILE_BYTES : MAX_TEXT_FILE_BYTES;
          if (size > sizeCeiling) return { excluded: relPath } as const;

          const entry = manifestStore.getEntry(relPath);
          if (entry && entry.mtime === mtime) return "skipped" as const; // mtime unchanged → skip

          // mtime changed → read/extract content + verify hash. Binary-safety
          // (content sniff) and doc extraction (pdf/docx/xlsx) both live in
          // readIndexableText — BOTH sync read sites (this loop and
          // checkStaleness below) call the SAME function so a doc's
          // content-hash can never diverge between "sync" and "staleness
          // check". A null result (binary file, or a doc that failed to
          // extract) is treated exactly like a read error: skip this file.
          const content = await readIndexableText(filePath, ext);
          if (content === null) return { excluded: relPath } as const;
          const hash = computeHash(content);

          if (entry && entry.hash === hash) {
            // Content identical despite mtime change — update mtime only.
            // Safe to write immediately (not gated behind flushStore): no
            // chunks/vectors change for this file this run, so there is
            // nothing in LanceDB this write could "lead". Matches the prior
            // JSON behavior of not preserving per-chunk hashes on this path
            // (chunks intentionally omitted here, same as before).
            manifestStore.upsertFile(relPath, hash, mtime, {});
            return "skipped" as const;
          }

          const parts = relPath.split("/");
          const module = parts.length > 1 ? parts[0] : "root";

          // OKF knowledge bundles are tracked in git and therefore walked by
          // this indexer, but they must NOT be chunked as raw markdown: both
          // pipelines key chunks by this same relPath, so the raw version would
          // replace the curated projection on every commit (the git hook runs
          // sync). Route them through the OKF projection instead — one pipeline,
          // and the bundle stays fresh via the watcher and hook for free.
          const okfRoute = routeOkfFile(relPath, content, okfDir);
          if (okfRoute) {
            if (okfRoute.skip) {
              // A skipped bundle file must hold NO chunks. Recording the
              // manifest alone is not enough: anything indexed before the
              // router covered this path — or before the bundle moved here —
              // keeps its raw chunks forever, because a skipped file never
              // reaches batchReplace to be replaced. This repo's own okf/log.md
              // sat in search results for exactly that reason. Delete before
              // the manifest write so a failure here retries next run rather
              // than being recorded as done.
              await store.deleteBySource(projectId, relPath);
              manifestStore.upsertFile(relPath, hash, mtime, {});
              return "skipped" as const;
            }
            return {
              relPath,
              hash,
              mtime,
              rawChunks: chunkContent(okfRoute.content, relPath, okfRoute.module),
            };
          }

          // Structural graph: parse + extract symbols (gated by same hash-skip above).
          // Skipped entirely when the WASM parser failed to initialise.
          // Best-effort: a single malformed/unsupported file must NOT abort the
          // whole sync (which would also kill embedding of every other file).
          // Any throw from warm/parse/extract is logged and structural work for
          // this file is skipped; embedding still proceeds below.
          // Populated when structural extraction succeeds — fed into
          // chunkContent below so code files get real AST-derived (cAST)
          // chunk boundaries instead of the regex/brace-counter fallback.
          // Stays empty on parse failure, unsupported extensions, or when
          // the WASM parser could not initialise — chunkContent falls back
          // to the legacy splitter automatically when boundaries is empty.
          let boundaries: ReturnType<typeof extractBoundaries> = [];

          try {
            if (pool) {
              const result = await pool.parseOne({ path: relPath, content, ext });
              if (result.error) {
                console.warn(`[sync] structural extraction skipped for ${relPath}:`, result.error);
              } else if (result.langId) {
                graph.replaceFile(relPath, result.langId, hash, mtime, result.symbols);
                boundaries = result.boundaries;
              }
            } else {
              if (parser && !warmedExts.has(ext)) {
                await parser.warm(ext);
                warmedExts.add(ext);
              }
              const pt = parser?.parseFile(ext, content) ?? null;
              if (pt) {
                try {
                  const syms = extract(pt.tree, pt.langId, content);
                  graph.replaceFile(relPath, pt.langId, hash, mtime, syms);
                  boundaries = extractBoundaries(pt.tree, pt.langId);
                } finally {
                  pt.tree.delete();
                }
              }
            }
          } catch (err) {
            console.warn(`[sync] structural extraction skipped for ${relPath}:`, err instanceof Error ? err.message : err);
          }

          return { relPath, hash, mtime, rawChunks: chunkContent(content, relPath, module, boundaries) };
        })
      );

      for (const r of results) {
        if (r === "skipped") { skipped++; }
        // `in` alone leaves the property `unknown` on the union members that
        // do not declare it, so the typeof check is what narrows it to string.
        else if ("excluded" in r && typeof r.excluded === "string") { excluded++; excludedSources.push(r.excluded); }
        else {
          pendingEntries.push(r);
          totalChanged++;
          // Outlives the window: edge resolution runs once, after every window
          // has written its symbols.
          changedRelPaths.push(r.relPath);
        }
      }
      readDone += batch.length;
      // Cumulative across windows against the whole-run file total, so the
      // reading bar stays the run's real progress spine now that reading,
      // embedding and storing interleave.
      onProgress?.({ phase: "reading", current: readDone, total: filePaths.length });
    }

    // Nothing changed in this window — no chunks to diff, embed or store.
    if (pendingEntries.length === 0) return;

    // Phase B: per-chunk hash diff — identify which chunks actually need re-embedding.
    // For each changed file, compare each chunk's content_hash against the stored manifest.
    // Chunks with an unchanged hash reuse the stored vector via store.getChunkById().
    // Chunks with a new/changed hash are collected for batch embedding.
    //
    // Structure: changedChunkInfos[i] = { entryIdx, chunkIdx } maps embed-slot → file+chunk.
    type ChunkInfo = { entryIdx: number; chunkIdx: number };
    const textsToEmbed: string[] = [];
    const changedChunkInfos: ChunkInfo[] = [];

    // reusedVectors[entryIdx][chunkIdx] = stored vector (or null if needs embedding)
    const reusedVectors: Array<Array<number[] | null>> = pendingEntries.map((e) =>
      new Array(e.rawChunks.length).fill(null)
    );

    // Collect unchanged-chunk ids first — one batched lookup (getChunksByIds)
    // instead of N sequential round-trips, the dominant cost on a normal
    // incremental sync where most chunks are unchanged. Falls back to the
    // per-id loop when the injected store doesn't implement the batch method.
    type UnchangedInfo = { entryIdx: number; chunkIdx: number; id: string };
    const unchangedInfos: UnchangedInfo[] = [];

    for (let ei = 0; ei < pendingEntries.length; ei++) {
      const entry = pendingEntries[ei];
      const prevEntry = manifestStore.getEntry(entry.relPath);
      const prevChunkHashes: Record<string, string> = prevEntry?.chunks ?? {};
      // ManifestStore.getEntry always returns a (possibly empty) chunks
      // object rather than undefined (unlike the old JSON shape, where an
      // old-format entry had no `chunks` key at all). That distinction is
      // moot here: when chunks is empty, every chunk id lookup below misses
      // and prevHash is undefined, forcing chunkChanged=true regardless of
      // this flag's value — so `!!prevEntry` is behaviorally equivalent to
      // the old `!!prevEntry?.chunks` for every reachable case.
      const hasChunkManifest = !!prevEntry;

      for (let ci = 0; ci < entry.rawChunks.length; ci++) {
        const raw = entry.rawChunks[ci];
        const prevHash = prevChunkHashes[raw.id];
        const chunkChanged = !hasChunkManifest || prevHash !== raw.content_hash;

        if (!chunkChanged) {
          unchangedInfos.push({ entryIdx: ei, chunkIdx: ci, id: raw.id });
        } else {
          changedChunkInfos.push({ entryIdx: ei, chunkIdx: ci });
          textsToEmbed.push(raw.content);
        }
      }
    }

    if (unchangedInfos.length > 0) {
      const storedById = store.getChunksByIds
        ? await store.getChunksByIds(projectId, unchangedInfos.map((u) => u.id))
        : null;

      for (const { entryIdx, chunkIdx, id } of unchangedInfos) {
        const stored = storedById
          ? storedById.get(id)
          : await store.getChunkById(projectId, id); // fallback: store has no batch method

        if (stored) {
          reusedVectors[entryIdx][chunkIdx] = stored.vector;
        } else {
          // Stored vector not found (e.g., store was wiped) — re-embed as fallback
          changedChunkInfos.push({ entryIdx, chunkIdx });
          textsToEmbed.push(pendingEntries[entryIdx].rawChunks[chunkIdx].content);
        }
      }
    }

    // Embed only the changed/new chunks in EMBED_BATCH_SIZE batches
    const embeddedVectors: (number[] | null)[] = new Array(textsToEmbed.length).fill(null);
    let embedDone = 0;
    // Per-window tally. Folded into the run-wide `embedFailed` once the retry
    // ladder below has settled, since the ladder recomputes it as it recovers.
    let windowEmbedFailed = 0;
    totalTextsToEmbed += textsToEmbed.length;
    // Window-local totals: the chunk count for the rest of the run is not known
    // yet, and a total that grows mid-run reads worse than a bar that fills
    // once per window. `reading` above carries whole-run progress.
    onProgress?.({ phase: "embedding", current: 0, total: textsToEmbed.length });

    if (embeddings.model === "none") {
      // Lexical-only mode: no embedding model configured (see
      // src/embeddings/null.ts). Every chunk gets NullEmbeddingClient's
      // placeholder vector directly — there is nothing to call, nothing
      // that can fail, and nothing to retry. Chunks still get stored and
      // are fully searchable via search_code (FTS); search_context degrades
      // to its existing lexical floor at query time (embed(query) → null).
      for (let i = 0; i < embeddedVectors.length; i++) embeddedVectors[i] = [0];
      embedDone = textsToEmbed.length;
      onProgress?.({ phase: "embedding", current: embedDone, total: textsToEmbed.length });
    } else {
      const batches: Array<{ startIdx: number; texts: string[] }> = [];
      for (let i = 0; i < textsToEmbed.length; i += EMBED_BATCH_SIZE) {
        batches.push({ startIdx: i, texts: textsToEmbed.slice(i, i + EMBED_BATCH_SIZE) });
      }
      await mapLimit(batches, EMBED_CONCURRENCY, async ({ startIdx, texts }) => {
        const vecs = await embeddings.embed(texts);
        if (vecs) {
          for (let j = 0; j < vecs.length; j++) embeddedVectors[startIdx + j] = vecs[j];
          embedDone = Math.min(embedDone + vecs.length, textsToEmbed.length);
          onProgress?.({ phase: "embedding", current: embedDone, total: textsToEmbed.length });
        } else {
          windowEmbedFailed += texts.length;
        }
      });

      // Resilience fallback: a concurrent embedding pass can fail wholesale
      // when Ollama's backing llama-server crashes under concurrent load —
      // even though single/sequential requests are reliable (confirmed live
      // and in the engram spike/lexical-graph-quality side-findings). Rather
      // than aborting the whole sync, retry ONLY the failed texts sequentially
      // (concurrency=1, smaller batches) before giving up.
      //
      // Breaker interaction: OllamaEmbeddingClient opens its circuit breaker
      // (HEALTH_COOLDOWN_MS = 30s) on failure, so a naive retry right after a
      // concurrent-pass failure would hit an OPEN breaker and get an instant
      // null with no network attempt. We call embeddings.reset() once, right
      // before this one deliberate recovery pass, to bypass that cooldown.
      // reset() is optional/duck-typed on EmbeddingClient — clients without a
      // breaker (test fakes, future implementations) simply don't have it, and
      // the fallback still runs (network calls are attempted either way; reset
      // only matters for clients WITH a breaker). The breaker's normal-operation
      // purpose (don't hammer a genuinely-down Ollama) stays intact: we only
      // bypass it for this single explicit recovery attempt, never routinely.
      if (windowEmbedFailed > 0) {
        const failedIndices: number[] = [];
        for (let i = 0; i < embeddedVectors.length; i++) {
          if (embeddedVectors[i] === null) failedIndices.push(i);
        }

        if (failedIndices.length > 0) {
          console.warn(
            `[sync] Embedding under load failed at concurrency=${EMBED_CONCURRENCY}; retrying sequentially...`
          );
          embeddings.reset?.();

          const SEQUENTIAL_BATCH_SIZE = Math.min(EMBED_BATCH_SIZE, 8);
          const sequentialBatches: Array<{ indices: number[]; texts: string[] }> = [];
          for (let i = 0; i < failedIndices.length; i += SEQUENTIAL_BATCH_SIZE) {
            const idxSlice = failedIndices.slice(i, i + SEQUENTIAL_BATCH_SIZE);
            sequentialBatches.push({
              indices: idxSlice,
              texts: idxSlice.map((idx) => textsToEmbed[idx]),
            });
          }

          await mapLimit(sequentialBatches, 1, async ({ indices, texts }) => {
            const vecs = await embeddings.embed(texts);
            if (vecs) {
              for (let j = 0; j < vecs.length; j++) {
                embeddedVectors[indices[j]] = vecs[j];
                windowEmbedFailed--;
              }
              embedDone = Math.min(embedDone + vecs.length, textsToEmbed.length);
              onProgress?.({ phase: "embedding", current: embedDone, total: textsToEmbed.length });
            }
            // On failure, the indices stay null / embedFailed stays counted —
            // same "report real error, nothing partially corrupt" guarantee
            // as the pre-fallback behavior (5beac8f).
          });

          // Ladder step 3 (final rescue): chunks STILL null after the sequential
          // pass above get one last shot, one text at a time (batch size 1,
          // concurrency 1) with exponential backoff between consecutive
          // failures. This is the smallest possible unit of work — on a
          // memory-constrained Ollama host even an 8-text sequential batch can
          // fail while a single-text request succeeds. See rescueEmbedPass for
          // the backoff/breaker-bypass details.
          const stillFailedIndices = failedIndices.filter((idx) => embeddedVectors[idx] === null);
          if (stillFailedIndices.length > 0) {
            await rescueEmbedPass(embeddings, textsToEmbed, stillFailedIndices, embeddedVectors, { sleeps: options.rescueSleeps });

            for (const idx of stillFailedIndices) {
              if (embeddedVectors[idx] !== null) {
                embedDone = Math.min(embedDone + 1, textsToEmbed.length);
              }
            }
            onProgress?.({ phase: "embedding", current: embedDone, total: textsToEmbed.length });

            // Only successfully embedded vectors are stored (unchanged
            // invariant) — embedFailed reflects whatever is STILL null now,
            // after every rung of the ladder has been tried.
            windowEmbedFailed = failedIndices.filter((idx) => embeddedVectors[idx] === null).length;
          }
        }
      }
    }

    // Distribute embedded vectors back into reusedVectors
    for (let i = 0; i < changedChunkInfos.length; i++) {
      const { entryIdx, chunkIdx } = changedChunkInfos[i];
      reusedVectors[entryIdx][chunkIdx] = embeddedVectors[i];
    }

    // Phase C: store every SAVE_EVERY files → progress updates, few fragments
    let storeBuf: { sources: string[]; chunks: Chunk[] } = { sources: [], chunks: [] };

    // R1: manifest writes for files in the current storeBuf are buffered
    // here and applied ONLY after the covering flushStore()'s batchReplace()
    // succeeds — the manifest must never lead LanceDB in durability. Every
    // push into storeBuf.chunks below is paired 1:1 with a push here, so
    // manifestBuf is empty exactly when storeBuf.chunks is empty.
    type ManifestOp =
      | { kind: "upsert"; path: string; hash: string; mtime: number; chunks: Record<string, string> }
      | { kind: "delete"; path: string };
    let manifestBuf: ManifestOp[] = [];

    async function flushStore() {
      if (storeBuf.chunks.length === 0) return;
      await store.batchReplace(projectId, storeBuf.sources, storeBuf.chunks);
      // Only reached once the store write above has succeeded.
      for (const op of manifestBuf) {
        if (op.kind === "upsert") manifestStore.upsertFile(op.path, op.hash, op.mtime, op.chunks);
        else manifestStore.deleteFile(op.path);
      }
      storeBuf = { sources: [], chunks: [] };
      manifestBuf = [];
    }

    for (let ei = 0; ei < pendingEntries.length; ei++) {
      const entry = pendingEntries[ei];
      const entryChunks: Chunk[] = entry.rawChunks
        .map((raw, ci) => ({ raw, vec: reusedVectors[ei][ci] }))
        .filter(({ vec }) => vec !== null)
        .map(({ raw, vec }) => ({
          id: raw.id, vector: vec!, content: raw.content,
          source: entry.relPath, module: raw.module,
          content_hash: raw.content_hash, updated_at: raw.updated_at,
          symbol_name: raw.symbol_name,
          // RawChunk.symbol_kind is SymbolKind since parser.ts/extract.ts were
          // made honest at the source — no assertion needed anymore.
          symbol_kind: raw.symbol_kind,
          signature: raw.signature,
          start_line: raw.start_line,
          end_line: raw.end_line,
        }));

      if (entryChunks.length === 0) continue;
      storeBuf.sources.push(entry.relPath);
      storeBuf.chunks.push(...entryChunks);

      // Only mark this file "synced" in the manifest if EVERY one of its
      // chunks actually embedded. Recording entry.hash unconditionally would
      // make the top-level `entry.hash === hash` check (above) treat this
      // file as unchanged forever, permanently skipping the chunks that
      // failed — silent, undetectable data loss surviving even future
      // reindexes. Leaving the manifest entry stale/absent forces this file
      // to be reprocessed (and its missing chunks retried) next sync.
      // Both branches are buffered into manifestBuf — applied by flushStore()
      // only after THIS file's chunks are durably stored (R1); the delete
      // branch is gated the same way even though its file was never fully
      // stored, for a single consistent apply-after-flush rule.
      if (entryChunks.length === entry.rawChunks.length) {
        const chunkHashes: Record<string, string> = {};
        for (const raw of entry.rawChunks) {
          chunkHashes[raw.id] = raw.content_hash;
        }
        manifestBuf.push({ kind: "upsert", path: entry.relPath, hash: entry.hash, mtime: entry.mtime, chunks: chunkHashes });
      } else {
        manifestBuf.push({ kind: "delete", path: entry.relPath });
      }
      ingested++;
      onProgress?.({ phase: "storing", current: ingested, total: totalChanged });

      // Flush every SAVE_EVERY files
      if (storeBuf.sources.length >= SAVE_EVERY) await flushStore();
    }
    await flushStore(); // flush remainder

    // Fold this window's results into the run-wide tallies BEFORE everything
    // above goes out of scope. Failed chunks are resolved to source:line here
    // for the same reason — `pendingEntries` and `embeddedVectors` are the only
    // things that can name them, and they do not survive this function.
    embedFailed += windowEmbedFailed;
    if (windowEmbedFailed > 0) {
      for (let i = 0; i < embeddedVectors.length; i++) {
        if (embeddedVectors[i] !== null) continue;
        const { entryIdx, chunkIdx } = changedChunkInfos[i];
        const entry = pendingEntries[entryIdx];
        const chunk = entry.rawChunks[chunkIdx];
        const lines = chunk.start_line
          ? `:${chunk.start_line}-${chunk.end_line ?? chunk.start_line}`
          : "";
        embedFailedSources.push(`${entry.relPath}${lines}`);
      }
    }
    }

    for (let windowStart = 0; windowStart < filePaths.length; windowStart += windowFiles) {
      await processWindow(filePaths.slice(windowStart, windowStart + windowFiles));
    }

    // Resolve cross-file call edges for every file parsed this run, batched
    // into a single transaction instead of one autocommit pair of UPDATEs per
    // file. That single transaction is the reason this stays here rather than
    // moving inside the window loop, which is also why the (cheap, strings-only)
    // path list is the one thing accumulated across windows.
    //
    // Correctness does NOT depend on the placement, and it is worth writing
    // down because the obvious worry is wrong: a caller in an early window
    // referencing a symbol defined in a later one still links, even resolving
    // per window. resolveEdgesForFile runs a SECOND update — "edges anywhere
    // whose target name was (re)defined in this file" — so the later window
    // repairs the earlier one on its way past. Verified by mutation: resolving
    // per window, with pruneDanglingEdges disabled too, still links the edge.
    graph.resolveEdgesForFiles(changedRelPaths);

    // 5. Detect deleted files (in manifest but no longer on disk).
    //    ONLY the authoritative full walk can do this: on the incremental
    //    (changedFiles) path `filePaths` holds just the changed files, so every
    //    OTHER indexed file would miss `currentRels` and be wiped from the store,
    //    graph, and manifest on every watcher save. Incremental syncs therefore
    //    never delete; real deletions are reconciled on the next full sync.
    // Mirror the file-collection predicate (line ~190): an empty changedFiles
    // array means "full walk, hash-gated" (the `--changed-only` CLI flag), which
    // CAN authoritatively detect deletions. Only a NON-EMPTY changedFiles list
    // (the watcher's incremental path) must skip deletion — otherwise every
    // unprocessed file would be wiped. Keep both guards' empty-array semantics in
    // lockstep.
    let deleted = 0;
    if (!changedFiles || changedFiles.length === 0) {
      // Normalize backslashes so these keys match the forward-slash manifest keys
      // (set during the read phase). Without this, on Windows EVERY manifest entry
      // misses currentRels and gets spuriously deleted.
      const currentRels = new Set(
        filePaths.map((f) =>
          (f.startsWith(root + "/") ? f.slice(root.length + 1) : f).replace(/\\/g, "/")
        )
      );
      // Collect first, delete in batches. Every lance delete commits a version
      // manifest, so deleting one source per call costs one version per FILE:
      // the sweep that removed 58,189 vendored files grew _versions from 16,070
      // to 78,786 manifests and 5GB, against ~200MB of real content. The graph
      // and manifest are local SQLite and stay per-file.
      const goneRelPaths: string[] = [];
      for (const relPath of priorPaths) {
        if (!currentRels.has(relPath)) {
          goneRelPaths.push(relPath);
          graph.deleteFile(relPath);
          manifestStore.deleteFile(relPath);
          deleted++;
        }
      }
      if (goneRelPaths.length > 0) {
        if (typeof (store as any).deleteBySources === "function") {
          await (store as any).deleteBySources(projectId, goneRelPaths);
        } else {
          for (const relPath of goneRelPaths) {
            await store.deleteBySource(projectId, relPath);
          }
        }
      }

      // The same manifest blind spot exists in the vector store: chunks whose
      // file the manifest no longer lists (a reindex clears it, a rebuilt
      // manifest never had them) outlive every sweep above and keep surfacing
      // in search. Reconcile the table's own sources against the walk.
      if (store.listSources) {
        const orphanSources = (await store.listSources(projectId)).filter((s) => !currentRels.has(s));
        if (orphanSources.length > 0) {
          if (typeof (store as any).deleteBySources === "function") {
            await (store as any).deleteBySources(projectId, orphanSources);
          } else {
            for (const source of orphanSources) await store.deleteBySource(projectId, source);
          }
        }
      }

      // The sweep above is manifest-driven, so it can only see paths the
      // manifest knows. Rows that exist ONLY in the graph — written by an older
      // pass whose ignore rules let `node_modules/` through, then orphaned when
      // the manifest was rebuilt without them — are invisible to it and survive
      // every sync AND every reindex (which clears the manifest, not the graph).
      // Left alone they dominate the call graph: PageRank then ranks vendored
      // internals above every project symbol and repo_map becomes unusable.
      // Reconcile against the graph's own contents on this authoritative walk.
      for (const relPath of graph.listFiles()) {
        if (!currentRels.has(relPath) && !priorPaths.has(relPath)) {
          graph.deleteFile(relPath);
          deleted++;
        }
      }
    }

    // Repair stale edge links after structural mutation. SQLite reuses rowids,
    // so a removed symbol's id can be reassigned — edges in OTHER files keeping
    // the stale dst_symbol_id would make `impact`/`findCallers` traverse the
    // wrong symbol. This happens on REPLACE too, not just delete: editing a file
    // to rename/remove a symbol cascade-deletes its old rows, but edges in
    // unchanged files (not in pendingEntries) are never revisited by
    // resolveEdgesForFile. So prune whenever anything was replaced or deleted.
    // Pure no-op syncs (nothing changed) skip the two full-table scans.
    if (deleted > 0 || changedRelPaths.length > 0) {
      graph.pruneDanglingEdges();
    }

    // 6. Build FTS + vector indexes so hybridSearch works
    await store.buildIndexes(projectId);

    // 6b. Keep storage bounded: refresh this project's registry entry (which
    // also stamps `missingSince` on any root that has vanished) and drop the
    // data of projects whose roots have been gone past the grace window.
    //
    // Registration used to happen only in `init`, so the missing-root clock
    // effectively never ran and dead projects kept their tables forever.
    //
    // Both steps are best-effort: reclaiming disk must never fail a sync that
    // has already written its index.
    try {
      const { DATA_DIR } = await import("../constants.js");
      const { registerProject, readRegistry } = await import(
        "../store/project-registry.js"
      );
      const { pruneOrphans, ORPHAN_GRACE_MS } = await import("../store/prune.js");

      await registerProject(DATA_DIR, projectId, root);

      if (typeof (store as any).listTables === "function") {
        const report = await pruneOrphans(
          store as any,
          await readRegistry(DATA_DIR),
          { now: Date.now(), graceMs: ORPHAN_GRACE_MS }
        );
        for (const c of report.deleted) {
          console.log(`  Pruned:   ${c.project} (root gone since ${new Date(c.missingSince!).toISOString().slice(0, 10)})`);
        }
      }
    } catch {
      // Non-fatal — the index is already built and durable.
    }

    // 7. Manifest is already durable — every write above (Phase A mtime
    // refresh, Phase C per-file upsert/delete, the deletion sweep) commits
    // directly via ManifestStore's own transactions. No wholesale rewrite
    // step needed anymore.

    // Detect total embed failure: had texts to embed but every vector is null.
    // A whole-run verdict, not a per-window one — one window failing entirely
    // while others succeed is a PARTIAL failure, and reporting "nothing was
    // stored" would be false.
    //
    // embedFailedSources is accumulated per window (see processWindow): the
    // arrays that can map a null vector back to its chunk are released with
    // their window, so the mapping has to happen while they are still alive.
    // The retry ladder (concurrent -> sequential -> one-by-one rescue) has
    // already ruled out transient blips by then, so anything listed is a
    // genuine, reproducible-on-every-sync failure worth fixing at the source.
    const totalEmbedFailure = totalTextsToEmbed > 0 && embedFailed === totalTextsToEmbed;
    const error = totalEmbedFailure
      ? `Embedding failed: 0/${totalTextsToEmbed} vectors produced (Ollama timeout or model unavailable). Nothing was stored.`
      : undefined;

    return {
      ingested,
      skipped,
      deleted,
      excluded,
      excludedSources,
      scanned: filePaths.length,
      embedFailed,
      embedFailedSources,
      error,
    };
  } finally {
    // 8. Dispose structural graph resources. The worker pool is always
    // ephemeral. The WASM parser is disposed only when runSync created it
    // (ownsGraph); on the injected-graph (MCP server) path it is the shared
    // process-wide instance, because dispose() does not release the WASM
    // module and a fresh parser per sync leaks. The graph is closed ONLY when runSync opened it —
    // an injected graph belongs to the caller (the MCP server) and must stay
    // open. The manifest store is always owned by runSync (never injected).
    if (parser && ownsGraph) { try { parser.dispose(); } catch {} }
    if (pool) { try { pool.dispose(); } catch {} }
    if (ownsGraph) { try { graph.close(); } catch {} }
    if (manifest) { try { manifest.close(); } catch {} }
  }
}

export interface StalenessOptions {
  /** Absolute path to the project root. */
  root: string;
}

export interface StalenessReport {
  /** Files whose disk hash differs from the manifest (need re-sync). */
  stale: number;
  /** Files whose disk hash matches the manifest (up-to-date). */
  current: number;
  /** Total files found on disk (excluding always-ignored). */
  total: number;
}

/**
 * Check how many files are stale (changed since last sync) without running sync.
 * Compares disk hashes against the persisted hash manifest.
 */
export async function checkStaleness(options: StalenessOptions): Promise<StalenessReport> {
  const { root } = options;

  const manifest = new ManifestStore(root);
  try {
    const gitignorePatterns = await loadPatterns(root);
    const filePaths = await listAllFiles(root, root, gitignorePatterns);
    const { stat } = await import("node:fs/promises");

    let stale = 0;
    let current = 0;

    for (const filePath of filePaths) {
      const relPath = (filePath.startsWith(root + "/")
        ? filePath.slice(root.length + 1)
        : filePath).replace(/\\/g, "/");

      // Same ext-aware size ceiling as the main sync loop above — a file
      // runSync would skip as oversized must not be read/extracted here
      // either, or checkStaleness and an actual sync could disagree.
      const dotIdx = relPath.lastIndexOf(".");
      const ext = dotIdx < 0 ? "" : relPath.slice(dotIdx);
      const sizeCeiling = isDocExtension(ext) ? MAX_DOC_FILE_BYTES : MAX_TEXT_FILE_BYTES;
      try {
        const s = await stat(filePath);
        if (s.size > sizeCeiling) continue;
      } catch {
        continue;
      }

      // Shares readIndexableText with the main sync loop (see runSync above)
      // — this is a correctness requirement, not a style preference: using
      // different read logic here would make a doc's content-hash diverge
      // between "sync" and "staleness check", causing it to perpetually
      // flag as stale.
      const content = await readIndexableText(filePath, ext);
      if (content === null) continue;
      const hash = computeHash(content);

      const entry = manifest.getEntry(relPath);
      if (entry && entry.hash === hash) {
        current++;
      } else {
        stale++;
      }
    }

    return { stale, current, total: filePaths.length };
  } finally {
    manifest.close();
  }
}

/** CLI entry point for the sync command. */
export async function execute(args: string[]): Promise<void> {
  const root = args.find((a) => !a.startsWith("--")) ?? process.cwd();
  const changedOnly = args.includes("--changed-only");

  if ((await readProjectId(root)) === null) {
    console.error(
      "Error: project not initialized. Run `project-brain init` first."
    );
    process.exit(1);
  }

  // One embedding run per machine, across every worktree — see embed-lock.ts.
  const { DATA_DIR } = await import("../constants.js");
  const {
    runWithEmbedLock,
    resolveEmbedLockWaitMs,
    formatQueuedMessage,
    formatWaitMessage,
    formatTimeoutMessage,
  } = await import("./embed-lock.js");
  const waitMs = resolveEmbedLockWaitMs();
  const outcome = await runWithEmbedLock({
    dataDir: DATA_DIR,
    root,
    coalesce: changedOnly,
    timeoutMs: waitMs,
    onWait: (holder) => console.log(formatWaitMessage(holder, waitMs)),
    run: syncOneRoot,
  });
  if (outcome.kind === "queued") {
    console.log(formatQueuedMessage(root, outcome.holder));
    return;
  }
  if (outcome.kind === "timeout") {
    console.error(formatTimeoutMessage(outcome.holder));
    process.exit(1);
  }
  if (outcome.exitCode !== 0) process.exit(outcome.exitCode);
}

async function readProjectId(root: string): Promise<string | null> {
  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  try {
    const config = JSON.parse(await readFile(join(root, ".project-brain", "project.json"), "utf-8"));
    return typeof config?.projectId === "string" ? config.projectId : null;
  } catch {
    return null;
  }
}

/**
 * Sync one root under its own per-root lock. Resolves to the exit code instead
 * of exiting, because the embed-lock holder also calls it for the roots that
 * coalesced behind it.
 */
export async function syncOneRoot(root: string, changedOnly: boolean): Promise<number> {
  const { LanceDbStore } = await import("../store/lancedb.js");

  const projectId = await readProjectId(root);
  if (projectId === null) {
    console.error(`Error: ${root} is not initialized. Run \`project-brain init\` there first.`);
    return 1;
  }

  // Single-flight: the post-commit hook spawns a sync per commit, detached and
  // in the background. Without this, every commit landed during a slow run
  // stacked another full-memory job beside the last one — the field report that
  // prompted this had 31 of them alive at once, 12 GB resident, until the
  // machine ran out of swap and the OS started killing unrelated processes.
  // Skipping (not queueing) is the right answer: the holder is about to index
  // the same working tree.
  const { acquireSyncLock, readLockHolder } = await import("./sync-lock.js");
  const { writeSyncStatus, writeSyncStatusSync, formatSkipMessage } = await import(
    "./sync-status.js"
  );
  const lock = await acquireSyncLock(root);
  if (lock === null) {
    // Best-effort holder lookup for the message only — a race here (the
    // holder just released) just means a slightly stale pid/age, never a
    // wrong decision about whether to skip.
    const holder = await readLockHolder(root);
    console.log(formatSkipMessage(projectId, holder));
    return 0;
  }

  const pid = process.pid;
  // Distinct from the `startedAt` further below (which times just the
  // runSync call for the "Duration:" line) — this one spans the whole
  // command, including model resolution, and is what the status file and
  // the skip message's age both measure against.
  const syncStartedAt = Date.now();
  // Written before any work starts so a reader (health, the skip message's
  // sibling `crashed` detection) can tell "in progress" from "never ran" —
  // and so a hard kill of this very process leaves behind a `running` record
  // that readSyncStatus later reports as `crashed` once the pid is dead.
  await writeSyncStatus(root, { outcome: "running", pid, startedAt: syncStartedAt, changedOnly });

  // Wall-clock budget, armed BEFORE the first call that can hang. Everything
  // below has its own per-request timeouts, but the model auto-pull has none,
  // and no per-request timeout bounds a run that keeps making progress far too
  // slowly to ever finish.
  const { resolveSyncTimeoutMs, startSyncWatchdog } = await import("./sync-watchdog.js");
  const timeoutMs = resolveSyncTimeoutMs();
  const cancelWatchdog = startSyncWatchdog({
    timeoutMs,
    onExpire: () => {
      const message =
        `sync: aborting after ${Math.round(timeoutMs / 1000)}s — this job is wedged, not slow. ` +
        `Set BRAIN_SYNC_TIMEOUT_MS to raise the budget, or 0 to remove it.`;
      console.error(`\n${message}`);
      // Synchronous: process.exit() below leaves no further event-loop turn
      // for an async write to land.
      writeSyncStatusSync(root, {
        outcome: "aborted",
        pid,
        startedAt: syncStartedAt,
        finishedAt: Date.now(),
        changedOnly,
        error: message,
      });
      // Exit without unwinding, and leave the lock file behind on purpose: the
      // next run reads a dead pid out of it and reclaims it immediately. That
      // is more reliable than asking a process we have just declared wedged to
      // complete an async cleanup first.
      process.exit(1);
    },
  });

  let exitCode = 0;
  try {
    const { DB_PATH, OLLAMA_HOST } = await import("../constants.js");
    const { createEmbeddingClient } = await import("../embeddings/factory.js");
    const { readTableMeta } = await import("../store/meta.js");
    const store = new LanceDbStore(DB_PATH);

    // Prefer the model the project's index was already built with (stored table
    // meta) over the registry default — otherwise sync on an existing project
    // built with a non-default model (e.g. nomic-embed-text) tries to embed with
    // the CURRENT registry default (qwen3-embedding), causing a dim mismatch and
    // total embed failure. An explicit BRAIN_EMBED_MODEL override still wins
    // (deliberate model-switch path).
    const storedMeta = await readTableMeta(DB_PATH, projectId);
    const embeddings = await createEmbeddingClient(resolveSyncModel({ envModel: process.env.BRAIN_EMBED_MODEL || undefined, storedMeta }), { host: OLLAMA_HOST, autoPull: true });

    console.log(`Syncing project: ${projectId}\n`);

    const { makeProgressPrinter, formatDuration, formatModelLabel } = await import("../indexer/progress.js");
    const { onProgress, clear } = makeProgressPrinter();

    const startedAt = Date.now();
    const result = await runSync({
      root,
      projectId,
      store,
      embeddings,
      changedFiles: changedOnly ? [] : undefined,
      onProgress,
      dbPath: DB_PATH,
    });

    clear();

    if (result.error) {
      // Total embed failure: do not report "Ingested: 0" as success
      console.error(`\nError: ${result.error}`);
      exitCode = 1;
      await writeSyncStatus(root, {
        outcome: "failed",
        pid,
        startedAt: syncStartedAt,
        finishedAt: Date.now(),
        changedOnly,
        error: result.error,
      });
    } else {
      console.log(`  Scanned:  ${result.scanned} files`);
      console.log(`  Ingested: ${result.ingested} files`);
      console.log(`  Skipped:  ${result.skipped} files (unchanged)`);
      if (result.deleted > 0) {
        console.log(`  Deleted:  ${result.deleted} files (removed from disk)`);
      }
      if (result.excluded > 0) {
        // Named, not just counted: a file dropped for being unreadable, oversized
        // or non-text is usually a surprise, and a bare count gives no way to tell
        // an expected vendored blob from a source file that should have indexed.
        console.log(`  Excluded: ${result.excluded} files (unreadable, oversized, or not indexable text)`);
        for (const source of result.excludedSources) console.log(`            - ${source}`);
      }
      console.log(`  Model:    ${formatModelLabel(embeddings.model)}`);
      console.log(`  Duration: ${formatDuration(Date.now() - startedAt)}`);
      if (result.embedFailed > 0) {
        console.warn(`  Warning:  ${result.embedFailed} chunks failed to embed (partial failure — stored what succeeded).`);
        for (const source of result.embedFailedSources) console.warn(`            - ${source}`);
        console.log("\nSync incomplete.");
        exitCode = syncExitCode(result);
      } else {
        console.log("\nSync complete.");
      }

      // Reported as `ok` even on a partial embed failure (exitCode above may
      // still be 1) — the run itself completed and stored what it could,
      // unlike `result.error` above where nothing was stored at all. `chunks`
      // is the store's own count rather than a running tally, so it reflects
      // reality even if this run only touched a subset of files.
      await writeSyncStatus(root, {
        outcome: "ok",
        pid,
        startedAt: syncStartedAt,
        finishedAt: Date.now(),
        changedOnly,
        files: result.ingested,
        chunks: await store.countChunks(projectId),
      });
    }
  } catch (err) {
    await writeSyncStatus(root, {
      outcome: "failed",
      pid,
      startedAt: syncStartedAt,
      finishedAt: Date.now(),
      changedOnly,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  } finally {
    // Both must run on the throw path too, or a crashed sync leaves the next
    // one locked out until the stale window expires.
    cancelWatchdog();
    await lock.release();
  }

  return exitCode;
}
