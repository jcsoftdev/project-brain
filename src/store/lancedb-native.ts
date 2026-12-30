import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { DATA_DIR } from "../constants.js";
import { isCompiledEntry } from "../env/install-origin.js";
import { installedAddonPath } from "./lancedb-addon.js";

export const NATIVE_LIBRARY_ENV = "NAPI_RS_NATIVE_LIBRARY_PATH";
const LANCE_ADDON = /^lancedb\..+\.node$/;
const CACHED_COPY = /^lancedb\..+\.node(\.\d+\.tmp)?$/;
const STALE_ADDON_MS = 24 * 60 * 60 * 1000;

export interface EmbeddedAddon {
  name: string;
  size: number;
  read(): Uint8Array;
}

export interface AddonCacheOptions {
  dir: string;
  now?: number;
  load?: (path: string) => unknown;
}

const requireAddon = createRequire(import.meta.url);

export function cachedAddonPath(addon: EmbeddedAddon, options: AddonCacheOptions): string | null {
  const target = join(options.dir, addon.name);
  const record = verifiedRecord(target);
  const now = options.now ?? Date.now();
  const verified = isVerified(target, record);
  if (!verified && !writeAddon(addon, target, options.dir)) return null;
  try {
    (options.load ?? requireAddon)(target);
  } catch {
    removeQuietly(target);
    removeQuietly(record);
    return null;
  }
  if (verified) markUsed(record, now);
  else recordVerified(target, record, now);
  pruneStaleAddons(options.dir, addon.name, now);
  return target;
}

const verifiedRecord = (addonPath: string): string => `${addonPath}.verified`;

function fingerprint(path: string): string {
  const { size, mtimeMs, ino } = statSync(path);
  return `${size}:${mtimeMs}:${ino}`;
}

function isVerified(target: string, record: string): boolean {
  try {
    return readFileSync(record, "utf-8") === fingerprint(target);
  } catch {
    return false;
  }
}

function attempt(action: () => void): boolean {
  try {
    action();
    return true;
  } catch {
    return false;
  }
}

function recordVerified(target: string, record: string, now: number): void {
  attempt(() => {
    writeFileSync(record, fingerprint(target));
    markUsed(record, now);
  });
}

function writeAddon(addon: EmbeddedAddon, target: string, dir: string): boolean {
  const staging = `${target}.${process.pid}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(staging, addon.read());
    renameSync(staging, target);
    return true;
  } catch {
    removeQuietly(staging);
    return false;
  }
}

function markUsed(path: string, now: number): void {
  attempt(() => utimesSync(path, now / 1000, now / 1000));
}

export function pruneStaleAddons(dir: string, keep: string | null, now: number): void {
  for (const name of safeReaddir(dir)) {
    if (name === keep || !CACHED_COPY.test(name)) continue;
    const path = join(dir, name);
    if (now - lastUsed(path) <= STALE_ADDON_MS) continue;
    removeQuietly(path);
    removeQuietly(verifiedRecord(path));
  }
}

function lastUsed(path: string): number {
  for (const candidate of [verifiedRecord(path), path]) {
    const stat = statSync(candidate, { throwIfNoEntry: false });
    if (stat) return stat.mtimeMs;
  }
  return Number.POSITIVE_INFINITY;
}

function removeQuietly(path: string): void {
  attempt(() => rmSync(path, { force: true }));
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function embeddedLanceAddons(): EmbeddedAddon[] {
  return (Bun.embeddedFiles as Array<Blob & { name?: string }>).flatMap(({ name, size }) => {
    if (!name || !LANCE_ADDON.test(name)) return [];
    const embeddedPath = join(dirname(Bun.main), name);
    return [{ name, size, read: () => readFileSync(embeddedPath) }];
  });
}

function separateAddonPath(cacheDir: string): string {
  const { execPath, platform, arch } = process;
  const path = installedAddonPath({ execPath, platform, arch, dataDir: DATA_DIR });
  pruneStaleAddons(cacheDir, null, Date.now());
  return path;
}

function lanceAddonPath(): string | null {
  if (!isCompiledEntry(Bun.main)) return null;
  const cacheDir = join(DATA_DIR, "native");
  const embedded = embeddedLanceAddons();
  if (embedded.length === 0) return separateAddonPath(cacheDir);
  return embedded.length === 1 ? cachedAddonPath(embedded[0]!, { dir: cacheDir }) : null;
}

export function useLanceAddon(env: NodeJS.ProcessEnv = process.env): () => void {
  const path = lanceAddonPath();
  if (!path) return () => {};
  const previous = env[NATIVE_LIBRARY_ENV];
  env[NATIVE_LIBRARY_ENV] = path;
  return () => {
    if (previous === undefined) delete env[NATIVE_LIBRARY_ENV];
    else env[NATIVE_LIBRARY_ENV] = previous;
  };
}

export const restoreNativeLibraryEnv = useLanceAddon();
