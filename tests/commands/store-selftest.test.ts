import { expect, test } from "bun:test";
import { runStoreSelfTest } from "../../src/commands/store-selftest.js";

test("runStoreSelfTest writes, indexes and finds rows by vector, text and both", async () => {
  expect(await runStoreSelfTest()).toBe(4);
});
