import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "../../scripts/install.sh");
const ASSET = "project-brain-linux-x64";

describe.skipIf(process.platform === "win32")("install.sh, run against a stubbed download server", () => {
  let root: string;
  let server: string;
  let home: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "brain-install-"));
    server = join(root, "server");
    home = join(root, "home");
    const stubs = join(root, "stubs");
    for (const dir of [server, home, stubs]) mkdirSync(dir);
    writeExecutable(join(stubs, "uname"), '#!/bin/sh\n[ "$1" = "-s" ] && echo Linux || echo x86_64\n');
    writeExecutable(
      join(stubs, "curl"),
      `#!/bin/sh
head=0; out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift ;;
    -*I*) head=1 ;;
    http*) url="$1" ;;
  esac
  shift
done
served="${server}/$(basename "$url")"
[ ! -f "${root}/offline" ] || exit 6
if [ "$head" = 1 ]; then
  [ -f "$served" ] && echo 200 || echo 404
  exit 0
fi
[ -f "$served" ] || exit 22
echo "$(basename "$url")" >> "${root}/downloads"
cp "$served" "$out"
`
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function writeExecutable(path: string, content: string): void {
    writeFileSync(path, content);
    chmodSync(path, 0o755);
  }

  function tar(output: string, cwd: string, ...entries: string[]): void {
    expect(spawnSync("tar", ["-czf", output, "-C", cwd, ...entries]).status).toBe(0);
  }

  function publishLibrary(version: string): string {
    const dir = mkdtempSync(join(root, "library-"));
    mkdirSync(join(dir, "package"));
    writeFileSync(join(dir, "package", "package.json"), JSON.stringify({ version }));
    writeFileSync(join(dir, "package", "lancedb.linux-x64-gnu.node"), `library ${version}`);
    const tarball = join(server, `lancedb-linux-x64-gnu-${version}.tgz`);
    tar(tarball, dir, "package");
    return createHash("sha256").update(readFileSync(tarball)).digest("hex");
  }

  function publishRelease(release: string, lancedb: string, sha256: string): void {
    const dir = mkdtempSync(join(root, "release-"));
    writeExecutable(join(dir, ASSET), `#!/bin/sh\necho ${release}\n`);
    writeFileSync(join(dir, "lancedb.txt"), `${lancedb} https://registry.test/lancedb-linux-x64-gnu-${lancedb}.tgz ${sha256}\n`);
    tar(join(server, `${ASSET}.tar.gz`), dir, ASSET, "lancedb.txt");
  }

  function install() {
    rmSync(join(root, "downloads"), { force: true });
    const run = spawnSync("sh", [SCRIPT], {
      encoding: "utf8",
      env: { PATH: `${join(root, "stubs")}:${process.env.PATH}`, HOME: home, TMPDIR: root, BRAIN_VERSION: "v1.0.0" },
    });
    const downloads = existsSync(join(root, "downloads")) ? readFileSync(join(root, "downloads"), "utf8").trim().split("\n") : [];
    return { ...run, downloads };
  }

  const installedVersion = () => spawnSync(join(home, ".local/bin/project-brain"), [], { encoding: "utf8" }).stdout.trim();
  const native = () => readdirSync(join(home, ".project-brain/native"));

  it("downloads the library once and leaves it out of the next upgrade", () => {
    const sha256 = publishLibrary("0.37.1");
    publishRelease("1.0.0", "0.37.1", sha256);
    const first = install();
    expect(first.stderr).toBe("");
    expect(first.downloads).toEqual([`${ASSET}.tar.gz`, "lancedb-linux-x64-gnu-0.37.1.tgz"]);
    expect(readFileSync(join(home, ".project-brain/native/lancedb-linux-x64-gnu-0.37.1/lancedb.linux-x64-gnu.node"), "utf8")).toBe("library 0.37.1");

    publishRelease("1.1.0", "0.37.1", sha256);
    const second = install();
    expect(second.downloads).toEqual([`${ASSET}.tar.gz`]);
    expect(installedVersion()).toBe("1.1.0");
  });

  it("replaces the library when a release needs another version", () => {
    publishRelease("1.0.0", "0.37.1", publishLibrary("0.37.1"));
    install();
    publishRelease("1.1.0", "0.38.0", publishLibrary("0.38.0"));
    expect(install().status).toBe(0);
    expect(native()).toEqual(["lancedb-linux-x64-gnu-0.38.0"]);
  });

  it("downloads the library again when its folder has lost the file", () => {
    publishRelease("1.0.0", "0.37.1", publishLibrary("0.37.1"));
    install();
    const library = join(home, ".project-brain/native/lancedb-linux-x64-gnu-0.37.1/lancedb.linux-x64-gnu.node");
    rmSync(library);
    expect(install().status).toBe(0);
    expect(existsSync(library)).toBe(true);
  });

  it("keeps the library of another platform that shares the home folder", () => {
    mkdirSync(join(home, ".project-brain/native/lancedb-darwin-arm64-0.36.0"), { recursive: true });
    publishRelease("1.0.0", "0.37.1", publishLibrary("0.37.1"));
    expect(install().status).toBe(0);
    expect(native().sort()).toEqual(["lancedb-darwin-arm64-0.36.0", "lancedb-linux-x64-gnu-0.37.1"]);
  });

  it("reports a network failure as one instead of looking for an older kind of release", () => {
    writeFileSync(join(root, "offline"), "");
    const run = install();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("could not reach");
  });

  it("refuses a library that does not match its checksum and keeps the installed version", () => {
    publishRelease("1.0.0", "0.37.1", publishLibrary("0.37.1"));
    install();
    publishLibrary("0.38.0");
    publishRelease("1.1.0", "0.38.0", "0".repeat(64));
    const run = install();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("does not match its checksum");
    expect(installedVersion()).toBe("1.0.0");
    expect(native()).toEqual(["lancedb-linux-x64-gnu-0.37.1"]);
  });

  it("still installs a release from before the split, which has a bare binary and no archive", () => {
    const old = join(root, "old-binary");
    writeExecutable(old, "#!/bin/sh\necho 0.57.0\n");
    copyFileSync(old, join(server, ASSET));
    const run = install();
    expect(run.status).toBe(0);
    expect(run.downloads).toEqual([ASSET]);
    expect(installedVersion()).toBe("0.57.0");
  });
});
