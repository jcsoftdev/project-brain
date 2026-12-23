import { existsSync, lstatSync, readdirSync } from "node:fs";
import { readFile, symlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { writeFileAtomic } from "../atomic-write.js";
import { withRefreshedHookCommands } from "../hooks/claude-settings.js";

type Json = Record<string, unknown>;

export const OVERLAY_FILE = "profile.json";
export const STATE_FILE = ".profile-sync.json";
export const OPT_OUT_FILE = ".no-profile-sync";
export const SHARED_ENTRIES = ["CLAUDE.md", "skills", "agents", "commands", "output-styles", "overrides", "themes", "keybindings.json"];

const MERGED_MAPS = new Set(["enabledPlugins", "extraKnownMarketplaces", "env", "modelSettings"]);
const PERMISSION_LISTS = ["allow", "deny", "ask", "additionalDirectories"];

export interface ProfilePaths {
  baseDir: string;
  baseClaudeJson: string;
  profileDir: string;
}

export interface SyncState {
  generated: Json;
  mcp: Json;
  pluginAttempts: Record<string, string>;
}

const PLUGIN_RETRY_MS = 24 * 60 * 60 * 1000;

export interface SyncReport {
  profileDir: string;
  skipped: "opted-out" | "is-base" | null;
  settingsWritten: boolean;
  absorbed: string[];
  mcpAdded: string[];
  linked: string[];
  missingPlugins: string[];
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const objectAt = (source: Json, key: string): Json => (isObject(source[key]) ? (source[key] as Json) : {});
const listAt = (source: Json, key: string): unknown[] => (Array.isArray(source[key]) ? (source[key] as unknown[]) : []);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const unionBy = (key: (item: unknown) => string) => (first: unknown[], second: unknown[]) => {
  const seen = new Set(first.map(key));
  return [...first, ...second.filter((item) => !seen.has(key(item)))];
};
const unionOf = unionBy((item) => JSON.stringify(item));

function hookIdentity(group: unknown): string {
  const entry = isObject(group) ? group : {};
  const commands = listAt(entry, "hooks").map((hook) => (isObject(hook) ? hook.command : hook));
  return JSON.stringify([entry.matcher ?? null, commands]);
}
const unionHookGroups = unionBy(hookIdentity);

function mergePermissions(base: Json, overlay: Json): Json {
  const merged: Json = { ...base, ...overlay };
  for (const list of PERMISSION_LISTS) {
    const combined = unionOf(listAt(base, list), listAt(overlay, list));
    if (combined.length > 0) merged[list] = combined;
  }
  return merged;
}

function mergeHooks(base: Json, overlay: Json): Json {
  const merged: Json = { ...base };
  for (const [event, groups] of Object.entries(overlay)) {
    merged[event] = unionHookGroups(listAt(base, event), Array.isArray(groups) ? groups : []);
  }
  return merged;
}

export function mergeProfileSettings(base: Json, overlay: Json): Json {
  const merged: Json = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    if (key === "permissions") merged[key] = mergePermissions(objectAt(base, key), isObject(value) ? value : {});
    else if (key === "hooks") merged[key] = mergeHooks(objectAt(base, key), isObject(value) ? value : {});
    else if (MERGED_MAPS.has(key) && isObject(value)) merged[key] = { ...objectAt(base, key), ...value };
    else merged[key] = value;
  }
  return merged;
}

function changedEntries(current: Json, reference: Json): Json {
  return Object.fromEntries(Object.entries(current).filter(([key, value]) => !same(value, reference[key])));
}

function changedHookGroups(current: Json, reference: Json): Json {
  const changed: Json = {};
  for (const [event, groups] of Object.entries(current)) {
    const known = new Set(listAt(reference, event).map(hookIdentity));
    const added = listAt(current, event).filter((group) => !known.has(hookIdentity(group)));
    if (Array.isArray(groups) && added.length > 0) changed[event] = added;
  }
  return changed;
}

function changedPermissions(current: Json, reference: Json): Json {
  const changed: Json = {};
  for (const [key, value] of Object.entries(current)) {
    if (PERMISSION_LISTS.includes(key)) {
      const added = listAt(current, key).filter((item) => !listAt(reference, key).some((known) => same(known, item)));
      if (added.length > 0) changed[key] = added;
    } else if (!same(value, reference[key])) changed[key] = value;
  }
  return changed;
}

export function settingsDrift(current: Json, reference: Json): Json {
  const drift: Json = {};
  for (const [key, value] of Object.entries(current)) {
    if (same(value, reference[key])) continue;
    const before = objectAt(reference, key);
    const now = isObject(value) ? value : {};
    const delta =
      key === "permissions" ? changedPermissions(now, before)
      : key === "hooks" ? changedHookGroups(now, before)
      : MERGED_MAPS.has(key) && isObject(value) ? changedEntries(now, before)
      : value;
    if (!isObject(delta) || Object.keys(delta).length > 0) drift[key] = delta;
  }
  return drift;
}

async function readJson(path: string): Promise<Json | null> {
  const text = await readFile(path, "utf8").catch(() => null);
  if (text === null) return null;
  const parsed = JSON.parse(text) as unknown;
  if (!isObject(parsed)) throw new Error(`${path} is not a JSON object`);
  return parsed;
}

const currentHooks = (settings: Json): Json => withRefreshedHookCommands(settings) ?? settings;

const writeJson = (path: string, value: unknown) => writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);

async function linkSharedEntries(baseDir: string, profileDir: string): Promise<string[]> {
  const linked: string[] = [];
  for (const entry of SHARED_ENTRIES) {
    const target = join(baseDir, entry);
    const link = join(profileDir, entry);
    if (!existsSync(target) || lstatExists(link)) continue;
    const made = await symlink(target, link).then(() => true, () => false);
    if (made) linked.push(entry);
  }
  return linked;
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

async function installedPluginKeys(profileDir: string): Promise<Set<string>> {
  const installed = await readJson(join(profileDir, "plugins", "installed_plugins.json")).catch(() => null);
  return new Set(Object.keys(objectAt(installed ?? {}, "plugins")));
}

function mcpUpdate(servers: Json, base: Json, lastCopied: Json): Json {
  return Object.fromEntries(
    Object.entries(base).filter(([name, server]) => !same(servers[name], server) && (!(name in servers) || same(servers[name], lastCopied[name])))
  );
}

export async function syncProfile(paths: ProfilePaths, now: Date = new Date()): Promise<SyncReport> {
  const { baseDir, baseClaudeJson, profileDir } = paths;
  const report: SyncReport = { profileDir, skipped: null, settingsWritten: false, absorbed: [], mcpAdded: [], linked: [], missingPlugins: [] };
  if (profileDir === baseDir) return { ...report, skipped: "is-base" };
  if (existsSync(join(profileDir, OPT_OUT_FILE))) return { ...report, skipped: "opted-out" };

  const settingsPath = join(profileDir, "settings.json");
  const overlayPath = join(profileDir, OVERLAY_FILE);
  const statePath = join(profileDir, STATE_FILE);
  const profileClaudeJsonPath = join(profileDir, ".claude.json");

  const baseSettings = currentHooks((await readJson(join(baseDir, "settings.json"))) ?? {});
  const baseMcp = objectAt((await readJson(baseClaudeJson)) ?? {}, "mcpServers");
  const current = await readJson(settingsPath);
  const stored = await readJson(statePath);
  const overlayOnDisk = currentHooks((await readJson(overlayPath)) ?? {});
  const profileClaudeJson = await readJson(profileClaudeJsonPath);
  const installed = await installedPluginKeys(profileDir);

  const state: SyncState = {
    generated: currentHooks(objectAt(stored ?? {}, "generated")),
    mcp: objectAt(stored ?? {}, "mcp"),
    pluginAttempts: objectAt(stored ?? {}, "pluginAttempts") as Record<string, string>,
  };
  const reference = stored === null ? baseSettings : state.generated;
  const drift = current === null ? {} : settingsDrift(currentHooks(current), reference);
  const overlay = Object.keys(drift).length > 0 ? mergeProfileSettings(overlayOnDisk, drift) : overlayOnDisk;
  const generated = mergeProfileSettings(baseSettings, overlay);

  if (overlay !== overlayOnDisk) {
    await writeJson(overlayPath, overlay);
    report.absorbed = Object.keys(drift);
  }
  if (!same(generated, current)) {
    await writeJson(settingsPath, generated);
    report.settingsWritten = true;
  }
  state.generated = generated;
  await writeJson(statePath, state);

  if (profileClaudeJson !== null) {
    const servers = objectAt(profileClaudeJson, "mcpServers");
    const update = mcpUpdate(servers, baseMcp, state.mcp);
    if (Object.keys(update).length > 0) {
      await writeJson(profileClaudeJsonPath, { ...profileClaudeJson, mcpServers: { ...servers, ...update } });
      report.mcpAdded = Object.keys(update);
    }
    state.mcp = baseMcp;
  }

  report.linked = await linkSharedEntries(baseDir, profileDir);

  const retryAfter = now.getTime() - PLUGIN_RETRY_MS;
  report.missingPlugins = Object.entries(objectAt(generated, "enabledPlugins"))
    .filter(([key, enabled]) => enabled === true && !installed.has(key))
    .map(([key]) => key)
    .filter((key) => !(Date.parse(state.pluginAttempts[key] ?? "") > retryAfter));
  for (const key of report.missingPlugins) state.pluginAttempts[key] = now.toISOString();

  await writeJson(statePath, state);
  return report;
}

export function discoverProfiles(home: string): string[] {
  return readdirSync(home, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(".claude-"))
    .map((entry) => join(home, entry.name))
    .filter((dir) => existsSync(join(dir, ".claude.json")));
}

export const profileName = (profileDir: string) => basename(profileDir);
