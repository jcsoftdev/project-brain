import { DATA_DIR, DB_PATH, OLLAMA_HOST } from "../constants.js";
import { createEmbeddingClient } from "../embeddings/factory.js";
import { makeEmbeddingResolver } from "../embeddings/resolver.js";
import { LanceDbStore } from "../store/lancedb.js";
import type { EmbeddingClient, VectorStore } from "../types.js";
import { indexingInTurns } from "./embed-lock.js";
import { runSync } from "./sync.js";

export const WATCH_SYNC_COMMAND = "watch-sync";

export interface WatchSyncRequest {
  root: string;
  projectId: string;
  changedFiles: string[];
}

export function watchSyncArgs(root: string, projectId: string): string[] {
  return [WATCH_SYNC_COMMAND, root, projectId];
}

export function encodeChangedFiles(changedFiles: string[]): string {
  return changedFiles.join("\n");
}

export function parseWatchSyncRequest(args: string[], stdin: string): WatchSyncRequest | null {
  const [root, projectId] = args;
  if (!root || !projectId) return null;
  return { root, projectId, changedFiles: stdin.split("\n").filter(Boolean) };
}

export interface WatchSyncDeps {
  store: VectorStore;
  embeddings: EmbeddingClient;
  embedTurnsDataDir?: string;
}

export async function syncChangedFiles(
  { root, projectId, changedFiles }: WatchSyncRequest,
  { store, embeddings, embedTurnsDataDir }: WatchSyncDeps
): Promise<boolean> {
  const result = await indexingInTurns(embedTurnsDataDir, root, embeddings, (client) =>
    runSync({ root, projectId, store, embeddings: client, changedFiles })
  );
  if (result.error) console.error(`[watch-sync] ${result.error}`);
  return !result.error;
}

async function processDeps(projectId: string): Promise<WatchSyncDeps> {
  const dbPath = process.env.BRAIN_DATA_DIR || DB_PATH;
  const defaultClient = await createEmbeddingClient(process.env.BRAIN_EMBED_MODEL || undefined, {
    host: OLLAMA_HOST,
    autoPull: false,
  });
  return {
    store: new LanceDbStore(dbPath),
    embeddings: await makeEmbeddingResolver({ dbPath, host: OLLAMA_HOST, defaultClient })(projectId),
    embedTurnsDataDir: DATA_DIR,
  };
}

export async function execute(args: string[]): Promise<void> {
  const request = parseWatchSyncRequest(args, await Bun.stdin.text());
  if (!request) {
    console.error(`usage: project-brain ${WATCH_SYNC_COMMAND} <root> <projectId> < changed-files`);
    process.exit(1);
  }
  if (request.changedFiles.length === 0) return;
  if (!(await syncChangedFiles(request, await processDeps(request.projectId)))) process.exit(1);
}
