#!/usr/bin/env bun
import { isReleaseTarget, lanceAddonFor, LANCEDB_VERSION, type ReleaseTarget } from "../src/store/lancedb-addon.js";

export function platformPackage(target: ReleaseTarget, version: string, repoUrl: string) {
  const [os, cpu] = target.split("-") as [string, string];
  return {
    name: `project-brain-${target}`,
    version,
    description: `${target} binary for project-brain`,
    repository: { type: "git", url: `git+${repoUrl}.git` },
    os: [os === "windows" ? "win32" : os],
    cpu: [cpu],
    license: "MIT",
    files: ["bin"],
    dependencies: { [lanceAddonFor(target).packageName]: LANCEDB_VERSION },
  };
}

if (import.meta.main) {
  const [target = "", tag, repoUrl] = process.argv.slice(2);
  if (!isReleaseTarget(target) || !tag || !repoUrl) {
    console.error("Usage: bun scripts/platform-package.ts <release target> <version> <repository url>");
    process.exit(1);
  }
  console.log(JSON.stringify(platformPackage(target, tag.replace(/^v/, ""), repoUrl), null, 2));
}
