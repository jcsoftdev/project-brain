import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedAddonPath, type EmbeddedAddon } from "../../src/store/lancedb-native.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const load = () => ({});

function addon(name: string, content: string): EmbeddedAddon & { reads: number } {
  const bytes = new TextEncoder().encode(content);
  const fake = {
    name,
    size: bytes.byteLength,
    reads: 0,
    read() {
      fake.reads++;
      return bytes;
    },
  };
  return fake;
}

describe("cachedAddonPath: the LanceDB addon a compiled binary loads from a path that outlives it", () => {
  let dir: string;
  beforeEach(() => {
    dir = join(mkdtempSync(join(tmpdir(), "brain-native-")), "native");
  });
  afterEach(() => rmSync(join(dir, ".."), { recursive: true, force: true }));

  it("writes the embedded addon once and reuses it on every later start", () => {
    const first = addon("lancedb.darwin-arm64-aaaa.node", "addon bytes");
    const path = cachedAddonPath(first, { dir, load });
    expect(path).toBe(join(dir, "lancedb.darwin-arm64-aaaa.node"));
    expect(readFileSync(path!, "utf-8")).toBe("addon bytes");

    const second = addon("lancedb.darwin-arm64-aaaa.node", "addon bytes");
    expect(cachedAddonPath(second, { dir, load })).toBe(path);
    expect(second.reads).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(["lancedb.darwin-arm64-aaaa.node", "lancedb.darwin-arm64-aaaa.node.verified"]);
  });

  it("rewrites a cached addon that changed after it last loaded, even at the same size", () => {
    const path = cachedAddonPath(addon("lancedb.x-aaaa.node", "full addon"), { dir, load })!;
    writeFileSync(path, "torn addon");
    const again = addon("lancedb.x-aaaa.node", "full addon");
    cachedAddonPath(again, { dir, load });
    expect(again.reads).toBe(1);
    expect(readFileSync(path, "utf-8")).toBe("full addon");
  });

  it("removes another release's addon only after a day in which no start used it", () => {
    const now = Date.now();
    const twoDaysAgo = now - 2 * DAY_MS;
    cachedAddonPath(addon("lancedb.x-old.node", "old"), { dir, now: twoDaysAgo, load });
    cachedAddonPath(addon("lancedb.x-reused.node", "reused"), { dir, now: twoDaysAgo, load });
    cachedAddonPath(addon("lancedb.x-reused.node", "reused"), { dir, now: now - 1000, load });

    cachedAddonPath(addon("lancedb.x-new.node", "new"), { dir, now, load });
    expect(readdirSync(dir).sort()).toEqual([
      "lancedb.x-new.node",
      "lancedb.x-new.node.verified",
      "lancedb.x-reused.node",
      "lancedb.x-reused.node.verified",
    ]);
    expect(statSync(join(dir, "lancedb.x-reused.node.verified")).mtimeMs).toBeCloseTo(now - 1000, -3);
  });

  it("drops a cached addon that will not load, so the binary falls back to its own extraction", () => {
    const refuse = () => {
      throw new Error("dlopen failed");
    };
    expect(cachedAddonPath(addon("lancedb.x-aaaa.node", "bad"), { dir, load: refuse })).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("answers null and leaves nothing behind when the addon cannot be written", () => {
    const broken: EmbeddedAddon = {
      name: "lancedb.x-aaaa.node",
      size: 3,
      read() {
        throw new Error("embedded file unreadable");
      },
    };
    expect(cachedAddonPath(broken, { dir, load })).toBeNull();
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  });
});
