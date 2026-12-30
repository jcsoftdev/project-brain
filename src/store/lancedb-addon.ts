import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import pkg from "../../package.json" with { type: "json" };

export const LANCEDB_VERSION: string = pkg.dependencies["@lancedb/lancedb"];
export const LANCEDB_SCOOP_APP = `project-brain-lancedb-${LANCEDB_VERSION}`;

const ADDON_BUILD_BY_TARGET = {
  "darwin-arm64": "darwin-arm64",
  "linux-x64": "linux-x64-gnu",
  "linux-arm64": "linux-arm64-gnu",
  "windows-x64": "win32-x64-msvc",
  "windows-arm64": "win32-arm64-msvc",
} as const;

export type ReleaseTarget = keyof typeof ADDON_BUILD_BY_TARGET;

export const RELEASE_TARGETS = Object.keys(ADDON_BUILD_BY_TARGET) as ReleaseTarget[];

export interface LanceAddon {
  packageName: string;
  fileName: string;
}

export function isReleaseTarget(target: string): target is ReleaseTarget {
  return Object.hasOwn(ADDON_BUILD_BY_TARGET, target);
}

export function lanceAddonFor(target: ReleaseTarget): LanceAddon {
  const build = ADDON_BUILD_BY_TARGET[target];
  return { packageName: `@lancedb/lancedb-${build}`, fileName: `lancedb.${build}.node` };
}

export interface AddonSearch {
  execPath: string;
  dataDir: string;
  platform: string;
  arch: string;
}

export function installedAddonPath(search: AddonSearch): string {
  const target = `${search.platform === "win32" ? "windows" : search.platform}-${search.arch}`;
  if (!isReleaseTarget(target)) throw new Error(`project-brain has no LanceDB library for ${target}.`);
  const addon = lanceAddonFor(target);
  const folders = addonFolders(realpathSync(search.execPath), search.dataDir, addon.packageName);
  const folder = folders.find((candidate) => holdsAddon(candidate, addon.fileName));
  if (folder) return join(folder, addon.fileName);
  throw new Error(
    `The LanceDB ${LANCEDB_VERSION} library (${addon.packageName}) is missing. ` +
      `Reinstall project-brain the way you installed it. Looked in:\n${folders.map((f) => `  ${f}`).join("\n")}`
  );
}

function addonFolders(execPath: string, dataDir: string, packageName: string): string[] {
  const binDir = dirname(execPath);
  const homebrew = join(binDir, "..", "libexec", "lancedb");
  const scoop = join(binDir, "..", "..", LANCEDB_SCOOP_APP, LANCEDB_VERSION);
  const installScript = join(dataDir, "native", `${packageName.split("/")[1]}-${LANCEDB_VERSION}`);
  const npm = ancestors(binDir).map((dir) => join(dir, "node_modules", packageName));
  return [homebrew, scoop, ...npm, installScript];
}

function ancestors(dir: string): string[] {
  const parent = dirname(dir);
  return parent === dir ? [dir] : [dir, ...ancestors(parent)];
}

function holdsAddon(folder: string, fileName: string): boolean {
  return existsSync(join(folder, fileName)) && packageVersion(folder) === LANCEDB_VERSION;
}

function packageVersion(folder: string): string | null {
  try {
    return JSON.parse(readFileSync(join(folder, "package.json"), "utf-8")).version;
  } catch {
    return null;
  }
}
