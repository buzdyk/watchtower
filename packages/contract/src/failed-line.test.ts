import { describe, expect, it } from "vitest";
import { failedReleaseLine, readFailedReleaseLine } from "./failed-line.ts";

describe("the line of a failed release", () => {
  it.for([
    ["git push origin main", "Failed at git push origin main: the push of main failed. Next: start a new release."],
    [null, "Failed: op_execute did not run. Open the watch for the cause."],
  ] as const)("builds the line for the step %s, and reads it back from the summary", ([step, line]) => {
    const cause = step ? "the push of main failed" : "op_execute did not run";
    expect(failedReleaseLine(step, cause, "start a new release")).toBe(line);
    expect(readFailedReleaseLine(`${line}\n\nThe output.`)).toEqual({ line, step });
  });

  it.for([null, "", "make up failed.\n\n`make up` exited with 2.", "Released a1b2c3d."])("reads no line from the summary %j", (summary) => {
    expect(readFailedReleaseLine(summary)).toBeNull();
  });
});
