#!/usr/bin/env bun
import { join } from "node:path";
import { isReleaseTarget, lanceAddonFor, LANCEDB_VERSION, type ReleaseTarget } from "../src/store/lancedb-addon.js";

const LOCKFILE = join(import.meta.dir, "../bun.lock");

export interface LancedbTarball {
  version: string;
  url: string;
  sha256: string;
}

export function lockedIntegrity(lockfile: string, packageName: string): string {
  const entry = lockfile.split("\n").find((line) => line.trimStart().startsWith(`"${packageName}": ["${packageName}@${LANCEDB_VERSION}"`));
  const integrity = entry?.match(/"(sha512-[A-Za-z0-9+/=]+)"/)?.[1];
  if (!integrity) throw new Error(`bun.lock has no integrity for ${packageName}@${LANCEDB_VERSION}`);
  return integrity;
}

export async function lancedbTarball(target: ReleaseTarget): Promise<LancedbTarball> {
  const { packageName } = lanceAddonFor(target);
  const url = `https://registry.npmjs.org/${packageName}/-/${packageName.split("/")[1]}-${LANCEDB_VERSION}.tgz`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  const bytes = new Uint8Array(await res.arrayBuffer());

  const expected = lockedIntegrity(await Bun.file(LOCKFILE).text(), packageName);
  const actual = `sha512-${new Bun.CryptoHasher("sha512").update(bytes).digest("base64")}`;
  if (actual !== expected) throw new Error(`${url} does not match bun.lock: expected ${expected}, got ${actual}`);

  return { version: LANCEDB_VERSION, url, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
}

if (import.meta.main) {
  const target = process.argv[2] ?? "";
  if (!isReleaseTarget(target)) {
    console.error("Usage: bun scripts/lancedb-tarball.ts <release target>");
    process.exit(1);
  }
  const { version, url, sha256 } = await lancedbTarball(target);
  console.log(`${version} ${url} ${sha256}`);
}
