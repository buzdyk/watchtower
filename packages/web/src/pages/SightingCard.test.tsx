import { describe, expect, it, vi } from "vitest";
import { sightingHint } from "../test/fixtures.ts";
import { hintText } from "./SightingCard.tsx";

// A cutoff that is not 0.9, so the test fails when the card uses its own copy of the cutoff.
vi.mock("@watchtower/contract", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@watchtower/contract")>()),
  DEV_CUTOFF: 0.8,
}));

describe("hintText", () => {
  it("caps a scoping pDev below the cutoff of the contract", () => {
    expect(hintText(sightingHint({ pDev: 0.85, answer: "scoping" }))).toBe("scoping 0.79");
    expect(hintText(sightingHint({ pDev: 0.42, answer: "scoping" }))).toBe("scoping 0.42");
  });
});
