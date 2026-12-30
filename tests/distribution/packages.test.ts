import { describe, expect, it, spyOn } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { renderFormula, renderLancedbScoopManifest, renderScoopManifest } from "../../scripts/gen-packages.js";
import { lancedbTarball, lockedIntegrity } from "../../scripts/lancedb-tarball.js";
import { platformPackage } from "../../scripts/platform-package.js";
import { LANCEDB_VERSION, lanceAddonFor, RELEASE_TARGETS } from "../../src/store/lancedb-addon.js";

const ROOT = join(import.meta.dir, "../..");
const byTarget = <T>(value: (target: string) => T) => ({
  "darwin-arm64": value("darwin-arm64"),
  "linux-x64": value("linux-x64"),
  "linux-arm64": value("linux-arm64"),
  "windows-x64": value("windows-x64"),
});
const sums = byTarget((target) => `sum-${target}`);
const tarballs = byTarget((target) => ({ version: "0.37.1", url: `https://registry.test/${target}.tgz`, sha256: `lance-${target}` }));
const releaseYaml = () => readFile(join(ROOT, ".github/workflows/release.yml"), "utf8");

describe("an upgrade downloads LanceDB only when its version changes", () => {
  it("Homebrew: the library is a resource whose URL, the key of its cache, no release number reaches", () => {
    const formula = renderFormula("9.9.9", sums, tarballs);
    expect(formula).toContain("v9.9.9/project-brain-darwin-arm64.tar.gz");
    expect(formula).toContain('(libexec/"lancedb").install resource("lancedb")');
    const resources = [...formula.matchAll(/resource "lancedb" do\n\s+url "(.+)"\n\s+version "(.+)"\n\s+sha256 "(.+)"/g)];
    expect(resources.map((match) => match.slice(1))).toEqual([
      ["https://registry.test/darwin-arm64.tgz", "0.37.1", "lance-darwin-arm64"],
      ["https://registry.test/linux-x64.tgz", "0.37.1", "lance-linux-x64"],
      ["https://registry.test/linux-arm64.tgz", "0.37.1", "lance-linux-arm64"],
    ]);
  });

  it("Homebrew: depends on no other formula of the tap, which Homebrew refuses until the user trusts it", () => {
    expect(renderFormula("9.9.9", sums, tarballs)).not.toContain("depends_on");
  });

  it("Scoop: the library is an app named after its version, since Scoop does not update an installed dependency", () => {
    expect(JSON.parse(renderScoopManifest("9.9.9", sums)).depends).toBe(`project-brain-lancedb-${LANCEDB_VERSION}`);
    const library = JSON.parse(renderLancedbScoopManifest(tarballs["windows-x64"]));
    expect(library.version).toBe("0.37.1");
    expect(library.architecture["64bit"]).toEqual({
      url: "https://registry.test/windows-x64.tgz",
      hash: "lance-windows-x64",
      extract_dir: "package",
    });
  });

  it("npm: each platform package depends on the exact library for its target", () => {
    const pkg = platformPackage("windows-arm64", "9.9.9", "https://github.com/jcsoftdev/project-brain");
    expect(pkg).toMatchObject({
      name: "project-brain-windows-arm64",
      version: "9.9.9",
      os: ["win32"],
      cpu: ["arm64"],
      dependencies: { "@lancedb/lancedb-win32-arm64-msvc": LANCEDB_VERSION },
    });
  });

  it("npm: the platform package names the repository, which npm checks against the provenance", () => {
    expect(platformPackage("linux-x64", "9.9.9", "https://github.com/jcsoftdev/project-brain").repository).toEqual({
      type: "git",
      url: "git+https://github.com/jcsoftdev/project-brain.git",
    });
  });

  it("the release binary leaves the library out", async () => {
    expect(await releaseYaml()).toMatch(/bun build .*--compile .*--external '@lancedb\/lancedb-\*'/);
  });
});

describe("library packages", () => {
  it("the release matrix builds exactly the targets the runtime knows a library for", async () => {
    const targets = [...(await releaseYaml()).matchAll(/^\s+target:\s*([a-z0-9-]+)\s*$/gm)].map((m) => m[1]!);
    expect(targets.sort()).toEqual([...RELEASE_TARGETS].sort());
  });

  it("every one has an integrity in bun.lock to check its download against", async () => {
    const lockfile = await readFile(join(ROOT, "bun.lock"), "utf8");
    for (const target of RELEASE_TARGETS) {
      expect(lockedIntegrity(lockfile, lanceAddonFor(target).packageName)).toStartWith("sha512-");
    }
  });

  it("a download that differs from bun.lock never reaches a formula", async () => {
    const download = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("tampered")) as unknown as typeof fetch);
    try {
      await expect(lancedbTarball("linux-x64")).rejects.toThrow("does not match bun.lock");
    } finally {
      download.mockRestore();
    }
  });
});
