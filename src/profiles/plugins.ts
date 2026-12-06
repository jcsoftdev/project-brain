import { readFile } from "node:fs/promises";
import { join } from "node:path";

export type ProfileCli = (args: string[], profileDir: string) => Promise<{ code: number; out: string }>;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

export function marketplaceArgument(entry: unknown): string | null {
  const source = isObject(entry) && isObject(entry.source) ? entry.source : null;
  if (source === null) return null;
  if (source.source === "directory" && typeof source.path === "string") return source.path;
  if (source.source === "github" && typeof source.repo === "string") return source.repo;
  if (typeof source.url === "string") return source.url;
  return null;
}

async function knownMarketplaces(profileDir: string): Promise<Set<string>> {
  const text = await readFile(join(profileDir, "plugins", "known_marketplaces.json"), "utf8").catch(() => "{}");
  const parsed = JSON.parse(text) as unknown;
  return new Set(isObject(parsed) ? Object.keys(parsed) : []);
}

export interface PluginInstallResult {
  installed: string[];
  failed: Array<{ plugin: string; reason: string }>;
}

export async function installMissingPlugins(
  profileDir: string,
  settings: Json,
  missing: string[],
  cli: ProfileCli
): Promise<PluginInstallResult> {
  const result: PluginInstallResult = { installed: [], failed: [] };
  const known = await knownMarketplaces(profileDir);
  const declared = isObject(settings.extraKnownMarketplaces) ? settings.extraKnownMarketplaces : {};
  for (const plugin of missing) {
    const marketplace = plugin.slice(plugin.lastIndexOf("@") + 1);
    const source = marketplaceArgument(declared[marketplace]);
    if (!known.has(marketplace) && source !== null) {
      const added = await cli(["plugin", "marketplace", "add", source], profileDir);
      if (added.code === 0) known.add(marketplace);
    }
    const installed = await cli(["plugin", "install", plugin, "--scope", "user"], profileDir);
    if (installed.code === 0) result.installed.push(plugin);
    else result.failed.push({ plugin, reason: installed.out.split("\n").pop() ?? "" });
  }
  return result;
}

export async function runProfileCli(args: string[], profileDir: string): Promise<{ code: number; out: string }> {
  const bin = Bun.which("claude");
  if (!bin) return { code: -1, out: "claude is not on PATH" };
  const proc = Bun.spawn([bin, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, CLAUDE_CONFIG_DIR: profileDir },
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out: `${out}${err}`.trim() };
}
