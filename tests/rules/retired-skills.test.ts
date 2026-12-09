import { describe, expect, it } from "bun:test";
import { migrateRetiredIds, predecessorsOf, successorOf } from "../../src/rules/retired-skills.js";

describe("migrateRetiredIds", () => {
  it("carries each answer about a retired skill to its successor", () => {
    expect(
      migrateRetiredIds(["skill:brain-ux-review", "hooks:suggest"], ["skill:brain-qa-only"])
    ).toEqual({ selected: ["skill:brain-ux-redesign", "hooks:suggest"], declined: ["skill:brain-bug-hunt"] });
  });

  it("lets an answer given under the new name win over the old one", () => {
    expect(
      migrateRetiredIds(["skill:brain-design-review"], ["skill:brain-visual-qa"])
    ).toEqual({ selected: [], declined: ["skill:brain-visual-qa"] });
  });

  it("leaves ids that were never renamed untouched", () => {
    expect(migrateRetiredIds(["skill:brain-audit"], ["skill:brain-okf"])).toEqual({
      selected: ["skill:brain-audit"],
      declined: ["skill:brain-okf"],
    });
  });
});

describe("successorOf and predecessorsOf", () => {
  it("map retired names both ways and pass other names through", () => {
    expect(successorOf("brain-qa-only")).toBe("brain-bug-hunt");
    expect(successorOf("brain-audit")).toBe("brain-audit");
    expect(predecessorsOf("brain-visual-qa")).toEqual(["brain-design-review"]);
    expect(predecessorsOf("brain-audit")).toEqual([]);
  });
});
