import { describe, expect, it } from "vitest";
import { CreateSightingHint, DecideSighting, hintAnswer } from "./sightings.ts";

describe("DecideSighting", () => {
  it("takes dismiss, scope and dev, each with or without a message", () => {
    for (const action of ["dismiss", "scope", "dev"] as const) {
      expect(DecideSighting.parse({ action })).toEqual({ action, message: null });
      expect(DecideSighting.parse({ action, message: " " })).toEqual({ action, message: null });
      expect(DecideSighting.parse({ action, message: "Look." })).toEqual({ action, message: "Look." });
    }
  });

  it("refuses another action", () => {
    for (const action of ["reply", "scoping", "later"]) {
      expect(DecideSighting.safeParse({ action, message: "Look." }).success).toBe(false);
    }
  });

  it("fails a message that is not a string with the type error of zod", () => {
    const result = DecideSighting.safeParse({ action: "scope", message: 5 });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toMatchObject([{ path: ["message"], code: "invalid_type" }]);
  });
});

describe("hintAnswer", () => {
  it("answers dev only when pDev is 0.9 or more", () => {
    expect(hintAnswer(0.94)).toBe("dev");
    expect(hintAnswer(0.9)).toBe("dev");
    expect(hintAnswer(0.8999)).toBe("scoping");
    expect(hintAnswer(0)).toBe("scoping");
  });

  it("takes a pDev between 0 and 1 only", () => {
    const hint = { forUpdatedAt: "2026-10-24T10:00:00.000Z", model: "jev-latest@1.14.0" };
    expect(CreateSightingHint.safeParse({ ...hint, pDev: 0.5 }).success).toBe(true);
    expect(CreateSightingHint.safeParse({ ...hint, pDev: 1.1 }).success).toBe(false);
    expect(CreateSightingHint.safeParse({ ...hint, pDev: -0.1 }).success).toBe(false);
  });
});
