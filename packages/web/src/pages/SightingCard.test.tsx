import { describe, expect, it, vi } from "vitest";
import { sightingHint } from "../test/fixtures.ts";
import { percentText } from "./SightingCard.tsx";

// A cutoff that is not 0.9, so the test fails when the card uses its own copy of the cutoff.
vi.mock("@watchtower/contract", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@watchtower/contract")>()),
  DEV_CUTOFF: 0.8,
}));

describe("percentText", () => {
  it("caps the Dev percent of a scoping answer below the cutoff of the contract", () => {
    expect(percentText(sightingHint({ pDev: 0.85, answer: "scoping" }), "dev")).toBe("79%");
    expect(percentText(sightingHint({ pDev: 0.42, answer: "scoping" }), "dev")).toBe("42%");
    expect(percentText(sightingHint({ pDev: 0.85, answer: "dev" }), "dev")).toBe("85%");
  });

  it("gives Scope the rest of P(dev)", () => {
    expect(percentText(sightingHint({ pDev: 0.42, answer: "scoping" }), "scope")).toBe("58%");
    expect(percentText(sightingHint({ pDev: 0.85, answer: "dev" }), "scope")).toBe("15%");
  });
});
