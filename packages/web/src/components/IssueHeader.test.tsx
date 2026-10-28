import { describe, expect, it } from "vitest";
import { IssueHeader } from "./IssueHeader.tsx";

// IssueHeader shows the PR icon link only on the title line, so the type rejects prUrl without
// titleLine. tsc checks these usages. The test does not render them.
describe("IssueHeader props", () => {
  it("accepts prUrl only with titleLine", () => {
    const usages = () => (
      <>
        <IssueHeader issue="WT-1" />
        <IssueHeader issue="WT-1" titleLine prUrl={null} />
        <IssueHeader issue="WT-1" titleLine prUrl="https://github.com/o/r/pull/1" />
        {/* @ts-expect-error prUrl without titleLine does nothing */}
        <IssueHeader issue="WT-1" prUrl="https://github.com/o/r/pull/1" />
      </>
    );
    expect(typeof usages).toBe("function");
  });
});
