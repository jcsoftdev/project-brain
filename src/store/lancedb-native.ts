import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { DATA_DIR } from "../constants.js";

export const NATIVE_LIBRARY_ENV = "NAPI_RS_NATIVE_LIBRARY_PATH";
const LANCE_ADDON = /^lancedb\..+\.node$/;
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

function recordVerified(target: string, record: string, now: number): void {
  try {
    writeFileSync(record, fingerprint(target));
    markUsed(record, now);
  } catch {
    // unrecorded: the next start writes the addon again
  }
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
  try {
    utimesSync(path, now / 1000, now / 1000);
  } catch {
    // a read-only cache still serves this start
  }
}

function pruneStaleAddons(dir: string, keep: string, now: number): void {
  for (const name of safeReaddir(dir)) {
    if (name === keep || name === verifiedRecord(keep) || name.endsWith(".verified")) continue;
    const path = join(dir, name);
    if (now - lastUsed(path) <= STALE_ADDON_MS) continue;
    removeQuietly(path);
    removeQuietly(verifiedRecord(path));
  }
}

function lastUsed(path: string): number {
  for (const candidate of [verifiedRecord(path), path]) {
    try {
      return statSync(candidate).mtimeMs;
    } catch {
      // no record yet: fall back to the addon itself
    }
  }
  return Number.POSITIVE_INFINITY;
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // held open (Windows): a later start retries
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function embeddedLanceAddon(): EmbeddedAddon | null {
  const candidates = (Bun.embeddedFiles as Array<Blob & { name?: string }>).filter((file) => LANCE_ADDON.test(file.name ?? ""));
  const blob = candidates.length === 1 ? candidates[0] : undefined;
  if (!blob?.name) return null;
  const embeddedPath = join(dirname(Bun.main), blob.name);
  return { name: blob.name, size: blob.size, read: () => readFileSync(embeddedPath) };
}

export function useCachedLanceAddon(env: NodeJS.ProcessEnv = process.env): () => void {
  const addon = embeddedLanceAddon();
  const path = addon && cachedAddonPath(addon, { dir: join(DATA_DIR, "native") });
  if (!path) return () => {};
  const previous = env[NATIVE_LIBRARY_ENV];
  env[NATIVE_LIBRARY_ENV] = path;
  return () => {
    if (previous === undefined) delete env[NATIVE_LIBRARY_ENV];
    else env[NATIVE_LIBRARY_ENV] = previous;
  };
}

export const restoreNativeLibraryEnv = useCachedLanceAddon();
