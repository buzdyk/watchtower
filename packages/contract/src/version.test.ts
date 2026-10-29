import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import * as schemas from "./schemas.ts";
import { CONTRACT_VERSION, contractVersion } from "./version.ts";

describe("CONTRACT_VERSION", () => {
  it("is a sha256 in hex", () => {
    expect(CONTRACT_VERSION).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is the same on two loads", async () => {
    vi.resetModules();
    const again = await import("./version.ts");
    expect(again.CONTRACT_VERSION).toBe(CONTRACT_VERSION);
    expect(contractVersion({ ...schemas })).toBe(CONTRACT_VERSION);
  });

  it("changes when a schema changes shape", () => {
    expect(contractVersion({ ...schemas, ClaimStop: schemas.ClaimStop.extend({ cause: z.string() }) })).not.toBe(
      CONTRACT_VERSION,
    );
    expect(contractVersion({ ...schemas, RunKind: z.enum(["scoping"]) })).not.toBe(CONTRACT_VERSION);
  });

  it("changes when the input of a schema with a transform changes shape", () => {
    expect(contractVersion({ ...schemas, CreateWatch: z.object({ prompt: z.number() }).transform((w) => w) })).not.toBe(
      CONTRACT_VERSION,
    );
  });

  it("does not change for a refine", () => {
    expect(contractVersion({ ...schemas, ClaimStop: schemas.ClaimStop.refine((c) => c.reason.length > 3) })).toBe(
      CONTRACT_VERSION,
    );
  });

  it("does not change for an export that is not a schema", () => {
    expect(contractVersion({ ...schemas, NOT_A_SCHEMA: 7 })).toBe(CONTRACT_VERSION);
  });
});
