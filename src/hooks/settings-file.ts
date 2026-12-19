import { readFile, realpath, stat } from "node:fs/promises";
import { writeFileAtomic } from "../atomic-write.js";

const ATTEMPTS = 2;

export type SettingsUpdate = "written" | "unchanged" | "skipped";

export async function updateSettingsFile(
  settingsPath: string,
  change: (settings: Record<string, unknown>) => object | null,
  afterRead?: () => Promise<void>
): Promise<SettingsUpdate> {
  const target = await realpath(settingsPath);

  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const before = await stat(target);
    const parsed: unknown = JSON.parse(await readFile(target, "utf-8"));
    await afterRead?.();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "skipped";

    const next = change(parsed as Record<string, unknown>);
    if (next === null) return "unchanged";

    const now = await stat(target);
    if (now.mtimeMs !== before.mtimeMs || now.size !== before.size) continue;
    await writeFileAtomic(target, `${JSON.stringify(next, null, 2)}\n`);
    return "written";
  }
  return "skipped";
}
