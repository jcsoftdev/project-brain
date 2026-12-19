import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { TestRun } from "./test-runners.js";

export interface ProjectProbe {
  git(directory: string, args: string[]): Promise<string | null>;
  readText(path: string): Promise<string | null>;
  realPath(path: string): Promise<string>;
}

export type Standing = "covered" | "unselected" | "undeclared" | "outside";

export interface ProjectPackage {
  directory: string;
  name: string;
  standing: Standing;
}

interface Manifest {
  directory: string;
  text: string;
}

export const nulSeparated = (output: string | null): string[] => (output ?? "").split("\0").filter((line) => line !== "");

export const isWithin = (file: string, directory: string): boolean =>
  file === directory || file.startsWith(directory.endsWith(sep) ? directory : directory + sep);

function directoriesUp(from: string, root: string): string[] {
  const parent = dirname(from);
  return from === root || parent === from ? [from] : [from, ...directoriesUp(parent, root)];
}

export async function nearestFile(from: string, root: string, names: string[], probe: ProjectProbe): Promise<Manifest | null> {
  for (const directory of directoriesUp(from, root)) {
    for (const name of names) {
      const text = await probe.readText(join(directory, name));
      if (text !== null) return { directory, text };
    }
  }
  return null;
}

async function manifestDirectories(within: string, root: string, names: string[], probe: ProjectProbe): Promise<string[]> {
  const listed = await probe.git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...names.map((name) => `*${name}`)]);
  const directories = nulSeparated(listed)
    .filter((file) => names.includes(basename(file)))
    .map((file) => dirname(join(root, file)));
  return [...new Set(directories)].filter((directory) => isWithin(directory, within));
}

async function manifestsWithin(within: string, root: string, name: string, probe: ProjectProbe): Promise<Manifest[]> {
  const directories = await manifestDirectories(within, root, [name], probe);
  const manifests = await Promise.all(directories.map(async (directory) => ({ directory, text: await probe.readText(join(directory, name)) })));
  return manifests.flatMap(({ directory, text }) => (text === null ? [] : [{ directory, text }]));
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const recordAt = (value: unknown, key: string): Record<string, unknown> => (isRecord(value) && isRecord(value[key]) ? value[key] : {});
const stringsIn = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : []);

const normalizedPattern = (pattern: string): string => pattern.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "") || ".";
const matchesAny = (path: string, patterns: string[]): boolean => patterns.some((pattern) => new Bun.Glob(normalizedPattern(pattern)).match(path));
const pathFrom = (directory: string, path: string): string => relative(directory, path) || ".";

interface CargoManifest {
  directory: string;
  name: string | null;
  workspace: Record<string, unknown> | null;
}

function readCargoManifest({ directory, text }: Manifest): CargoManifest {
  const manifest: unknown = Bun.TOML.parse(text);
  const { name } = recordAt(manifest, "package");
  const isWorkspace = isRecord(manifest) && isRecord(manifest.workspace);
  return { directory, name: typeof name === "string" ? name : null, workspace: isWorkspace ? recordAt(manifest, "workspace") : null };
}

async function cargoWorkspace(from: string, root: string, probe: ProjectProbe): Promise<CargoManifest | null> {
  for (const directory of directoriesUp(from, root)) {
    const text = await probe.readText(join(directory, "Cargo.toml"));
    const manifest = text === null ? null : readCargoManifest({ directory, text });
    if (manifest?.workspace) return manifest;
  }
  return null;
}

async function cargoPackages(run: TestRun, root: string, probe: ProjectProbe): Promise<ProjectPackage[] | null> {
  const nearest = await nearestFile(run.directory, root, ["Cargo.toml"], probe);
  const top = nearest && (await cargoWorkspace(nearest.directory, root, probe));
  if (!top?.workspace) return null;
  const startsAtTop = nearest?.directory === top.directory;
  const declared = stringsIn(top.workspace.members);
  const excluded = stringsIn(top.workspace.exclude).map((path) => resolve(top.directory, path));
  const byDefault = stringsIn(top.workspace["default-members"]);
  if (!run.everyPackage && (!startsAtTop || (byDefault.length === 0 && top.name !== null))) return null;

  const crates = (await manifestsWithin(top.directory, root, "Cargo.toml", probe)).map(readCargoManifest);
  const otherWorkspaces = crates.filter(({ directory, workspace }) => workspace !== null && directory !== top.directory).map(({ directory }) => directory);
  const separate = [...excluded, ...otherWorkspaces];
  const isSelected = (path: string, name: string): boolean =>
    (run.everyPackage || byDefault.length === 0 || matchesAny(path, byDefault)) && !matchesAny(name, run.excludedPackages);
  const standingOf = (directory: string, name: string): Standing => {
    const path = pathFrom(top.directory, directory);
    if (separate.some((other) => isWithin(directory, other))) return "outside";
    if (path !== "." && !matchesAny(path, declared)) return "undeclared";
    return isSelected(path, name) ? "covered" : "unselected";
  };
  const packages = crates.flatMap(({ directory, name }) => (name === null ? [] : [{ directory, name, standing: standingOf(directory, name) }]));
  return [...packages, ...separate.map((directory): ProjectPackage => ({ directory, name: "", standing: "outside" }))];
}

async function declaredMemberPatterns(directory: string, manager: string, probe: ProjectProbe): Promise<string[]> {
  if (manager === "pnpm") {
    const text = await probe.readText(join(directory, "pnpm-workspace.yaml"));
    const settings: unknown = text === null ? null : Bun.YAML.parse(text);
    return isRecord(settings) ? stringsIn(settings.packages) : [];
  }
  const text = await probe.readText(join(directory, "package.json"));
  const manifest: unknown = text === null ? null : JSON.parse(text);
  if (!isRecord(manifest)) return [];
  return stringsIn(isRecord(manifest.workspaces) ? manifest.workspaces.packages : manifest.workspaces);
}

export interface JsWorkspace {
  directory: string;
  packages: ProjectPackage[];
}

export async function jsWorkspace(from: string, root: string, manager: string, script: string, probe: ProjectProbe): Promise<JsWorkspace | null> {
  for (const directory of directoriesUp(from, root)) {
    const patterns = await declaredMemberPatterns(directory, manager, probe);
    const included = patterns.filter((pattern) => !pattern.startsWith("!"));
    const excluded = patterns.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1));
    if (included.length === 0) continue;
    const manifests = await manifestsWithin(directory, root, "package.json", probe);
    const members = manifests.filter((manifest) => {
      const path = pathFrom(directory, manifest.directory);
      return path !== "." && matchesAny(path, included) && !matchesAny(path, excluded);
    });
    const packages = members.map((member): ProjectPackage => {
      const manifest: unknown = JSON.parse(member.text);
      const name = isRecord(manifest) && typeof manifest.name === "string" ? manifest.name : "";
      const definesScript = typeof recordAt(manifest, "scripts")[script] === "string";
      return { directory: member.directory, name, standing: definesScript ? (name === "" ? "undeclared" : "covered") : "unselected" };
    });
    return { directory, packages };
  }
  return null;
}

export async function scriptBody(from: string, root: string, script: string, probe: ProjectProbe): Promise<Manifest | null> {
  const manifest = await nearestFile(from, root, ["package.json"], probe);
  const body = manifest && recordAt(JSON.parse(manifest.text), "scripts")[script];
  return manifest && typeof body === "string" ? { directory: manifest.directory, text: body } : null;
}

const GRADLE_SETTINGS = ["settings.gradle.kts", "settings.gradle"];
const GRADLE_BUILD_FILES = ["build.gradle.kts", "build.gradle"];
const LINE_COMMENT = /\/\/[^\n]*/g;
const GRADLE_INCLUDE = /(?<![\w.])include\s*\(?((?:\s*["'][^"'$]+["']\s*,?)+)/g;

const quotedPaths = (list: string): string[] => [...list.matchAll(/["']([^"']+)["']/g)].map(([, path]) => path!.replace(/^:?/, ":"));
const declaredModules = (settings: string): string[] =>
  [...settings.replace(LINE_COMMENT, "").matchAll(GRADLE_INCLUDE)].flatMap(([, list]) => quotedPaths(list!));

async function gradlePackages(run: TestRun, root: string, probe: ProjectProbe): Promise<ProjectPackage[] | null> {
  const settings = await nearestFile(run.directory, root, GRADLE_SETTINGS, probe);
  if (settings === null) {
    const directories = await manifestDirectories(root, root, GRADLE_BUILD_FILES, probe);
    return directories.map((directory) => ({ directory, name: "", standing: "undeclared" }));
  }
  const top = settings.directory;
  const [settingsDirectories, buildDirectories] = await Promise.all([
    manifestDirectories(top, root, GRADLE_SETTINGS, probe),
    manifestDirectories(top, root, GRADLE_BUILD_FILES, probe),
  ]);
  const separate = [...settingsDirectories.filter((directory) => directory !== top), join(top, "buildSrc")];
  const modules = new Map(declaredModules(settings.text).map((path) => [join(top, ...path.split(":")), path]));
  const inScope = (directory: string): Standing => (isWithin(directory, run.directory) ? "covered" : "unselected");
  return [
    ...[...modules].map(([directory, name]): ProjectPackage => ({ directory, name, standing: inScope(directory) })),
    ...[...new Set([top, ...buildDirectories])]
      .filter((directory) => !modules.has(directory) && !separate.some((other) => isWithin(directory, other)))
      .map((directory): ProjectPackage => ({ directory, name: "", standing: "undeclared" })),
    ...separate.map((directory): ProjectPackage => ({ directory, name: "", standing: "outside" })),
  ];
}

export async function packagesOf(run: TestRun, root: string, probe: ProjectProbe): Promise<ProjectPackage[] | null> {
  if (run.kind === "rust") return cargoPackages(run, root, probe);
  if (run.runner === "gradle") return gradlePackages(run, root, probe);
  return null;
}

export function ownerOf(path: string, packages: ProjectPackage[]): ProjectPackage | null {
  const owners = packages.filter(({ directory }) => isWithin(path, directory));
  return owners.reduce<ProjectPackage | null>((deepest, owner) => (owner.directory.length > (deepest?.directory.length ?? -1) ? owner : deepest), null);
}
