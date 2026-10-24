import { describe, expect, it } from "vitest";
import { issuePrompt, systemAppend, watchScopingPrompt } from "../src/prompts.ts";
import { issue } from "./fakes.ts";

describe("record_extraction in the prompts", () => {
  it("tells each session to call record_extraction for work that has no ticket", () => {
    for (const append of [systemAppend(false, true), systemAppend(true, true), systemAppend(false, false)]) {
      expect(append).toMatch(/^When you find work that has no ticket, call record_extraction for each piece\./m);
    }
  });

  it("tells the implementation to record work outside the spec, not to build it", () => {
    expect(issuePrompt("implementation", issue())).toMatch(
      /^4\. Make the change\. Add tests for it\. Do not build work outside the spec: call record_extraction for each piece of it\.$/m,
    );
  });

  it("tells a scoping run without an issue to record each piece of unfiled work", () => {
    expect(watchScopingPrompt("Look into the logs.")).toMatch(
      /^3\. Call record_extraction for each piece of unfiled work that you find/m,
    );
  });
});
