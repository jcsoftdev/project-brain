import { describe, expect, it } from "bun:test";
import { backgroundScope } from "../../src/commands/background-priority.js";

function recorder() {
  const switches: boolean[] = [];
  return { switches, inBackground: backgroundScope((background) => switches.push(background)) };
}

describe("backgroundScope", () => {
  it("drops to background for the work and restores after it", async () => {
    const { switches, inBackground } = recorder();
    const seen: boolean[][] = [];
    const result = await inBackground(async () => {
      seen.push([...switches]);
      return 7;
    });
    expect(result).toBe(7);
    expect(seen).toEqual([[true]]);
    expect(switches).toEqual([true, false]);
  });

  it("stays in background until the last overlapping run ends", async () => {
    const { switches, inBackground } = recorder();
    let releaseFirst!: () => void;
    const first = inBackground(() => new Promise<void>((resolve) => (releaseFirst = resolve)));
    await inBackground(async () => {});
    expect(switches).toEqual([true]);
    releaseFirst();
    await first;
    expect(switches).toEqual([true, false]);
  });

  it("restores normal priority when the work throws", async () => {
    const { switches, inBackground } = recorder();
    await expect(inBackground(async () => Promise.reject(new Error("sync failed")))).rejects.toThrow("sync failed");
    expect(switches).toEqual([true, false]);
  });
});
