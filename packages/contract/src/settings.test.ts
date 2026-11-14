import { describe, expect, it } from "vitest";
import * as index from "./index.ts";
import { DEFAULT_TEAM_SETTINGS, TeamSettings } from "./settings.ts";

describe("settings.ts", () => {
  // ADR 0036 names packages/contract/src/settings.ts as the file of DEFAULT_TEAM_SETTINGS, and holds it.
  it("holds DEFAULT_TEAM_SETTINGS, and the index exports it", () => {
    expect(TeamSettings.parse(DEFAULT_TEAM_SETTINGS)).toEqual(DEFAULT_TEAM_SETTINGS);
    expect(index.DEFAULT_TEAM_SETTINGS).toBe(DEFAULT_TEAM_SETTINGS);
    expect(index.TeamSettings).toBe(TeamSettings);
  });
});
