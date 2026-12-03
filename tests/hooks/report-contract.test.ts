import { describe, expect, it } from "bun:test";
import { reportContractOutput } from "../../src/hooks/report-contract.js";

describe("browser limits in a delegation", () => {
  const call = (prompt: string) => ({ tool_name: "Agent", tool_input: { description: "x", prompt } });

  it("adds the limits when the prompt is about a browser, after the report contract", () => {
    const out = reportContractOutput(call("Walk the app in the browser and check the cashier flow.")) as any;
    const prompt: string = out.hookSpecificOutput.updatedInput.prompt;
    expect(prompt).toContain("## Browser limits");
    expect(prompt).toContain("`<agent>-<role>`");
    expect(prompt).toContain("At most 4 pages");
    expect(prompt).toContain("Close every page");
    expect(prompt).toContain("claude-in-chrome");
    expect(prompt).toContain("## Report contract");
  });

  it("leaves a prompt that is not about a browser without them", () => {
    const out = reportContractOutput(call("Refactor the parser module.")) as any;
    expect(out.hookSpecificOutput.updatedInput.prompt).not.toContain("## Browser limits");
  });

  it("adds them once", () => {
    const first = (reportContractOutput(call("Open Chrome and look at the page.")) as any).hookSpecificOutput.updatedInput.prompt;
    expect(reportContractOutput(call(first))).toBeNull();
    expect(first.match(/## Browser limits/g)).toHaveLength(1);
  });
});

describe("a delegation in auto mode", () => {
  const call = (prompt: string) => ({ tool_name: "Agent", permission_mode: "auto", tool_input: { description: "x", prompt } });
  const reasonFor = (prompt: string): string => {
    const out = reportContractOutput(call(prompt)) as any;
    expect(out.hookSpecificOutput.updatedInput).toBeUndefined();
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    return out.hookSpecificOutput.permissionDecisionReason;
  };

  it("denies instead of rewriting, because auto mode refuses a call a hook changed", () => {
    expect(reasonFor("Refactor the parser module.")).toContain("## Report contract");
  });

  it("names every missing section in the reason", () => {
    const reason = reasonFor("Open Chrome and look at the page.");
    expect(reason).toContain("## Report contract");
    expect(reason).toContain("## Browser limits");
  });

  it("lets the resent call through once the reason's text is appended", () => {
    const original = "Open Chrome and look at the page.";
    const appended = reasonFor(original).split("verbatim:\n\n")[1];
    expect(reportContractOutput(call(`${original}\n\n${appended}`))).toBeNull();
  });

  it("asks only for the section still missing when the resend added one of two", () => {
    const original = "Open Chrome and look at the page.";
    const reason = reasonFor(`${original}\n\n## Report contract\nVerdict first.`);
    expect(reason).toContain("## Browser limits");
    expect(reason.split("verbatim:")[1]).not.toContain("## Report contract");
  });

  it("starts the appended text at the heading when the prompt ends in whitespace", () => {
    expect(reasonFor("Refactor the parser module.  \n\n\t").split("verbatim:\n\n")[1].startsWith("## Report contract")).toBe(true);
  });

  it("still rewrites when the payload carries no permission mode", () => {
    const out = reportContractOutput({ tool_name: "Task", tool_input: { description: "x", prompt: "Refactor it." } }) as any;
    expect(out.hookSpecificOutput.updatedInput.prompt).toContain("## Report contract");
  });

  it("still rewrites outside auto mode", () => {
    const out = reportContractOutput({ tool_name: "Agent", permission_mode: "default", tool_input: { description: "x", prompt: "Refactor it." } }) as any;
    expect(out.hookSpecificOutput.updatedInput.prompt).toContain("## Report contract");
  });
});
