import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DRAIN_MS } from "@watchtower/contract";
import { FETCH_TIMEOUT_MS, INSTALL_TIMEOUT_MS, STEP_TIMEOUTS, actionSteps } from "../src/ops.ts";

// The Makefile of this repo.
const MAKEFILE = fileURLToPath(new URL("../../../Makefile", import.meta.url));

// The allowance for the restart step after the drain of op_execute: make runner, make up or watchtower runner. The
// restart step has no timeout (STEP_TIMEOUTS of ops-steps.ts), so a restart step that runs longer can still be killed.
const RESTART_STEP_MS = 5 * 60_000;

// The longest time before the drain: the fetch of the check of a release, then the steps of the pull with local
// commits, each at its STEP_TIMEOUTS. runner in a project runs only watchtower install before its drain.
const RELEASE_BEFORE_DRAIN_MS = FETCH_TIMEOUT_MS + actionSteps("release", 1).reduce((sum, step) => sum + (STEP_TIMEOUTS[step.join(" ")] ?? 0), 0);
const BEFORE_DRAIN_MS = Math.max(RELEASE_BEFORE_DRAIN_MS, INSTALL_TIMEOUT_MS);

function makeVariable(name: string): number {
  const match = readFileSync(MAKEFILE, "utf8").match(new RegExp(`^${name} \\?= (\\d+)$`, "m"));
  if (!match) throw new Error(`The Makefile has no line "${name} ?= <seconds>".`);
  return Number(match[1]);
}

describe("SUPERVISOR_STOP_TIMEOUT of the Makefile", () => {
  // make supervisor waits for the ops command, and op_execute can run the steps of the pull, then drain for DRAIN_MS
  // before its restart step. A shorter timeout kills the supervisor during the drain: the drain record stays, and no
  // restart runs.
  it("is at least the steps before the drain, DRAIN_MS and the restart step", () => {
    expect(RELEASE_BEFORE_DRAIN_MS).toBe(900_000);
    expect(makeVariable("SUPERVISOR_STOP_TIMEOUT") * 1000).toBeGreaterThanOrEqual(BEFORE_DRAIN_MS + DRAIN_MS + RESTART_STEP_MS);
  });
});
