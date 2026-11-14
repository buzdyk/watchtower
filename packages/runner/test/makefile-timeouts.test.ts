import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DRAIN_MS } from "@watchtower/contract";

// The Makefile of this repo.
const MAKEFILE = fileURLToPath(new URL("../../../Makefile", import.meta.url));

// The restart step after the drain of op_execute: make runner, make up or watchtower runner.
const RESTART_STEP_MS = 5 * 60_000;

function makeVariable(name: string): number {
  const match = readFileSync(MAKEFILE, "utf8").match(new RegExp(`^${name} \\?= (\\d+)$`, "m"));
  if (!match) throw new Error(`The Makefile has no line "${name} ?= <seconds>".`);
  return Number(match[1]);
}

describe("SUPERVISOR_STOP_TIMEOUT of the Makefile", () => {
  // make supervisor waits for the ops command, and op_execute can drain for DRAIN_MS before its restart step. A shorter
  // timeout kills the supervisor during the drain: the drain record stays, and no restart runs.
  it("is at least DRAIN_MS plus the restart step", () => {
    expect(makeVariable("SUPERVISOR_STOP_TIMEOUT") * 1000).toBeGreaterThanOrEqual(DRAIN_MS + RESTART_STEP_MS);
  });
});
