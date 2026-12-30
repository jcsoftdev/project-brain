import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installedAddonPath, LANCEDB_VERSION, lanceAddonFor, RELEASE_TARGETS } from "../../src/store/lancedb-addon.js";

const ROOT = join(import.meta.dir, "../..");
const HOST = { platform: "darwin", arch: "arm64" };
const { packageName, fileName } = lanceAddonFor("darwin-arm64");

describe("installedAddonPath: where each install channel puts the LanceDB library", () => {
  let root: string;
  let dataDir: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brain-addon-")));
    dataDir = join(root, "home", ".project-brain");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function executable(...path: string[]): string {
    const execPath = join(root, ...path);
    mkdirSync(dirname(execPath), { recursive: true });
    writeFileSync(execPath, "");
    return execPath;
  }

  function addonAt(folder: string, version = LANCEDB_VERSION): string {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ version }));
    writeFileSync(join(folder, fileName), "library");
    return join(folder, fileName);
  }

  const locate = (execPath: string) => installedAddonPath({ ...HOST, execPath, dataDir });

  it("Homebrew: follows the bin link into the keg and its libexec link to the library formula", () => {
    const execPath = executable("Cellar", "project-brain", "1.0.0", "bin", "project-brain");
    addonAt(join(root, "opt", "project-brain-lancedb", "libexec"));
    const libexec = join(root, "Cellar", "project-brain", "1.0.0", "libexec");
    mkdirSync(libexec);
    symlinkSync(join(root, "opt", "project-brain-lancedb", "libexec"), join(libexec, "lancedb"));
    mkdirSync(join(root, "bin"));
    symlinkSync(execPath, join(root, "bin", "project-brain"));
    expect(locate(join(root, "bin", "project-brain"))).toBe(join(libexec, "lancedb", fileName));
  });

  it("npm and bun: finds the package hoisted beside the platform package", () => {
    const execPath = executable("node_modules", "project-brain-darwin-arm64", "bin", "project-brain-native");
    const addon = addonAt(join(root, "node_modules", packageName));
    expect(locate(execPath)).toBe(addon);
  });

  it("npm: prefers the matching copy nested in the platform package over another version hoisted above it", () => {
    const execPath = executable("node_modules", "project-brain-darwin-arm64", "bin", "project-brain-native");
    addonAt(join(root, "node_modules", packageName), "0.0.1");
    const nested = addonAt(join(root, "node_modules", "project-brain-darwin-arm64", "node_modules", packageName));
    expect(locate(execPath)).toBe(nested);
  });

  it("Scoop: finds the current version of the library app", () => {
    const execPath = executable("apps", "project-brain", "1.0.0", "project-brain.exe");
    const addon = addonAt(join(root, "apps", "project-brain-lancedb", "current"));
    expect(locate(execPath)).toBe(addon);
  });

  it("install script: finds the library kept under the data folder", () => {
    const execPath = executable("home", ".local", "bin", "project-brain");
    const addon = addonAt(join(dataDir, "native", `lancedb-${LANCEDB_VERSION}`));
    expect(locate(execPath)).toBe(addon);
  });

  it("refuses a library of another version and says what is missing", () => {
    const execPath = executable("node_modules", "project-brain-darwin-arm64", "bin", "project-brain-native");
    addonAt(join(root, "node_modules", packageName), "0.0.1");
    expect(() => locate(execPath)).toThrow(`The LanceDB ${LANCEDB_VERSION} library (${packageName}) is missing`);
  });

  it("names the target when no library exists for it", () => {
    const execPath = executable("bin", "project-brain");
    expect(() => installedAddonPath({ platform: "darwin", arch: "x64", execPath, dataDir })).toThrow("darwin-x64");
  });
});

describe("LanceDB version", () => {
  it("is pinned exactly, since installs compare it with the library's own version", () => {
    expect(LANCEDB_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("has a package for every release target in the version LanceDB itself asks for", () => {
    const lancedb = JSON.parse(readFileSync(join(ROOT, "node_modules/@lancedb/lancedb/package.json"), "utf-8"));
    expect(lancedb.version).toBe(LANCEDB_VERSION);
    for (const target of RELEASE_TARGETS) {
      expect(lancedb.optionalDependencies).toHaveProperty([lanceAddonFor(target).packageName], LANCEDB_VERSION);
    }
  });
});
