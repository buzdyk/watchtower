import { describe, expect, it } from "vitest";
import * as index from "./index.ts";
import { globRegex } from "./merge.ts";
import { DEFAULT_TEAM_SETTINGS, defaultTeamSettings, MODEL_KINDS, missingHoldPaths, REQUIRED_HOLD_PATHS, SettingsVersion, StoredTeamSettings, storedTeamSettings, TeamSettings, WriteSettingsVersion } from "./settings.ts";

describe("settings.ts", () => {
  // ADR 0036 names this file as the source of DEFAULT_TEAM_SETTINGS.
  it("holds DEFAULT_TEAM_SETTINGS, and the index exports it", () => {
    expect(TeamSettings.parse(DEFAULT_TEAM_SETTINGS)).toEqual(DEFAULT_TEAM_SETTINGS);
    expect(index.DEFAULT_TEAM_SETTINGS).toBe(DEFAULT_TEAM_SETTINGS);
    expect(index.TeamSettings).toBe(TeamSettings);
  });

  // StoredTeamSettings alone gives a missing key the value of DEFAULT_TEAM_SETTINGS, and drops an unknown key.
  it("reads a stored version with a missing key with the default, and drops an unknown key", () => {
    const { maxRuns: _, ...missing } = { ...DEFAULT_TEAM_SETTINGS, autoMerge: "rules" as const };
    const version = { id: "v", team: "WT", number: 1, note: "", createdAt: "2026-11-14T00:00:00.000Z" };
    expect(SettingsVersion.parse({ ...version, settings: { ...missing, extra: 1 } }).settings).toEqual({
      ...DEFAULT_TEAM_SETTINGS,
      autoMerge: "rules",
    });
    expect(StoredTeamSettings.parse({}).mergeHoldPaths).not.toBe(DEFAULT_TEAM_SETTINGS.mergeHoldPaths);
    expect(Object.keys(StoredTeamSettings.out.shape)).toEqual(Object.keys(TeamSettings.shape));
    expect(WriteSettingsVersion.safeParse({ base: null, note: "", settings: missing }).success).toBe(false);
    expect(WriteSettingsVersion.safeParse({ base: null, note: "", settings: { ...DEFAULT_TEAM_SETTINGS, extra: 1 } }).success).toBe(false);
  });

  // WT-926: a version from before releaseCheckWrites has releaseTestPr. A number there turned the test tools on.
  it("reads a version with releaseTestPr and no releaseCheckWrites as on for a number and off for null, and drops releaseTestPr", () => {
    const { releaseCheckWrites: _, ...old } = DEFAULT_TEAM_SETTINGS;
    expect(StoredTeamSettings.parse({ ...old, releaseTestPr: 469 })).toEqual({ ...DEFAULT_TEAM_SETTINGS, releaseCheckWrites: true });
    expect(StoredTeamSettings.parse({ ...old, releaseTestPr: null })).toEqual({ ...DEFAULT_TEAM_SETTINGS, releaseCheckWrites: false });
    expect(StoredTeamSettings.parse({ releaseTestPr: 469 }).releaseCheckWrites).toBe(true);
    expect(StoredTeamSettings.parse({}).releaseCheckWrites).toBe(false);
    expect(StoredTeamSettings.parse({ releaseTestPr: 469, releaseCheckWrites: false }).releaseCheckWrites).toBe(false);
    expect(StoredTeamSettings.parse({ releaseTestPr: null, releaseCheckWrites: true }).releaseCheckWrites).toBe(true);
    expect(StoredTeamSettings.safeParse({ releaseTestPr: 469, releaseCheckWrites: "yes" }).success).toBe(false);
  });

  // max_open_prs: a version from before the key reads with the limit 4. Null is no limit.
  it("reads a version with no maxOpenPrs key with 4, and a write takes null or a whole number of 1 or more", () => {
    const { maxOpenPrs: _m, ...old } = DEFAULT_TEAM_SETTINGS;
    expect(DEFAULT_TEAM_SETTINGS.maxOpenPrs).toBe(4);
    expect(StoredTeamSettings.parse(old).maxOpenPrs).toBe(4);
    expect(StoredTeamSettings.parse({ ...old, maxOpenPrs: null }).maxOpenPrs).toBeNull();
    const write = (settings: unknown) => WriteSettingsVersion.safeParse({ base: null, note: "", settings }).success;
    expect(write({ ...DEFAULT_TEAM_SETTINGS, maxOpenPrs: null })).toBe(true);
    expect(write({ ...DEFAULT_TEAM_SETTINGS, maxOpenPrs: 1 })).toBe(true);
    expect(write(old)).toBe(false);
    for (const bad of [0, -1, 1.5, "2"]) expect(write({ ...DEFAULT_TEAM_SETTINGS, maxOpenPrs: bad })).toBe(false);
  });

  // linear_project: a version from before the key reads null, the whole Linear team. A write trims the ref.
  it("reads a version with no linearProject key with null, and a write takes null or a ref that is not blank", () => {
    const { linearProject: _p, ...old } = DEFAULT_TEAM_SETTINGS;
    expect(DEFAULT_TEAM_SETTINGS.linearProject).toBeNull();
    expect(StoredTeamSettings.parse(old).linearProject).toBeNull();
    expect(StoredTeamSettings.parse({ ...old, linearProject: "5f0c1a2b3c4d" }).linearProject).toBe("5f0c1a2b3c4d");
    const write = (settings: unknown) => WriteSettingsVersion.safeParse({ base: null, note: "", settings });
    expect(write({ ...DEFAULT_TEAM_SETTINGS, linearProject: " 5f0c1a2b3c4d " }).data?.settings.linearProject).toBe("5f0c1a2b3c4d");
    expect(write({ ...DEFAULT_TEAM_SETTINGS, linearProject: null }).success).toBe(true);
    expect(write(old).success).toBe(false);
    for (const bad of ["", " ", 1]) expect(write({ ...DEFAULT_TEAM_SETTINGS, linearProject: bad }).success).toBe(false);
  });

  // linear_team: a version from before the key reads null, the Linear team whose key is the team key (WT-1076).
  it("reads a version with no linearTeam key with null, and a write takes null or a team key", () => {
    const { linearTeam: _t, ...old } = DEFAULT_TEAM_SETTINGS;
    expect(DEFAULT_TEAM_SETTINGS.linearTeam).toBeNull();
    expect(StoredTeamSettings.parse(old).linearTeam).toBeNull();
    expect(StoredTeamSettings.parse({ ...old, linearTeam: "DEV" }).linearTeam).toBe("DEV");
    const write = (settings: unknown) => WriteSettingsVersion.safeParse({ base: null, note: "", settings });
    expect(write({ ...DEFAULT_TEAM_SETTINGS, linearTeam: "DEV" }).data?.settings.linearTeam).toBe("DEV");
    expect(write({ ...DEFAULT_TEAM_SETTINGS, linearTeam: null }).success).toBe(true);
    expect(write(old).success).toBe(false);
    for (const bad of ["", "dev", "DEV-1", 1]) expect(write({ ...DEFAULT_TEAM_SETTINGS, linearTeam: bad }).success).toBe(false);
  });

  it("reads a version with no threshold key with 0.8, and a write needs each threshold from 0 to 1", () => {
    const { outputProofThreshold: _o, lightReviewThreshold: _l, ...old } = DEFAULT_TEAM_SETTINGS;
    expect(StoredTeamSettings.parse(old)).toMatchObject({ outputProofThreshold: 0.8, lightReviewThreshold: 0.8 });
    expect(StoredTeamSettings.parse({ ...old, outputProofThreshold: 0.6 })).toMatchObject({ outputProofThreshold: 0.6, lightReviewThreshold: 0.8 });
    const write = (settings: unknown) => WriteSettingsVersion.safeParse({ base: null, note: "", settings }).success;
    expect(write({ ...DEFAULT_TEAM_SETTINGS, outputProofThreshold: 0, lightReviewThreshold: 1 })).toBe(true);
    expect(write({ ...old, lightReviewThreshold: 0.8 })).toBe(false);
    expect(write({ ...old, outputProofThreshold: 0.8 })).toBe(false);
    for (const bad of [-0.01, 1.01, "0.8", null]) {
      expect(write({ ...DEFAULT_TEAM_SETTINGS, outputProofThreshold: bad })).toBe(false);
      expect(write({ ...DEFAULT_TEAM_SETTINGS, lightReviewThreshold: bad })).toBe(false);
    }
  });

  it("reads a version with no fullReviewPaths key with the default list, and a write needs a list of hold globs", () => {
    const { fullReviewPaths: _f, ...old } = DEFAULT_TEAM_SETTINGS;
    expect(DEFAULT_TEAM_SETTINGS.fullReviewPaths).toEqual([
      "packages/runner/src/gate.ts",
      "packages/contract/src/merge.ts",
      "packages/runner/src/merge-check.ts",
      "packages/runner/src/run-env.ts",
      "packages/runner/src/mcp-servers.ts",
      "packages/runner/src/tools.ts",
      "packages/runner/src/handoff-tools.ts",
      "packages/runner/src/answer-tools.ts",
      "packages/runner/src/issue-tools.ts",
      "packages/runner/src/scoping-tools.ts",
      "packages/runner/src/ops-tools.ts",
      "packages/runner/src/test-tools.ts",
      "packages/runner/src/test-pr.ts",
      "packages/runner/src/pr-url.ts",
    ]);
    expect(StoredTeamSettings.parse(old).fullReviewPaths).toEqual(DEFAULT_TEAM_SETTINGS.fullReviewPaths);
    expect(StoredTeamSettings.parse(old).fullReviewPaths).not.toBe(DEFAULT_TEAM_SETTINGS.fullReviewPaths);
    expect(StoredTeamSettings.parse({ ...old, fullReviewPaths: [] }).fullReviewPaths).toEqual([]);
    const write = (settings: unknown) => WriteSettingsVersion.safeParse({ base: null, note: "", settings }).success;
    expect(write({ ...DEFAULT_TEAM_SETTINGS, fullReviewPaths: [] })).toBe(true);
    expect(write({ ...DEFAULT_TEAM_SETTINGS, fullReviewPaths: ["docs/**", "src/*.ts"] })).toBe(true);
    expect(write(old)).toBe(false);
    for (const bad of [["/docs/**"], ["./a.ts"], ["docs/"], ["{a,b}.ts"], [""], [" a.ts"], "docs/**", null]) {
      expect(write({ ...DEFAULT_TEAM_SETTINGS, fullReviewPaths: bad }), JSON.stringify(bad)).toBe(false);
    }
  });

  it("reads a version with no testPaths key with the default list, and a write needs a list of hold globs (WT-916)", () => {
    const { testPaths: _t, ...old } = DEFAULT_TEAM_SETTINGS;
    expect(DEFAULT_TEAM_SETTINGS.testPaths).toEqual(["**/test/**", "**/tests/**", "**/__tests__/**", "**/spec/**", "**/*.test.*", "**/*.spec.*", "**/*_test.*", "**/test_*.*"]);
    expect(StoredTeamSettings.parse(old).testPaths).toEqual(DEFAULT_TEAM_SETTINGS.testPaths);
    expect(StoredTeamSettings.parse(old).testPaths).not.toBe(DEFAULT_TEAM_SETTINGS.testPaths);
    expect(StoredTeamSettings.parse({ ...old, testPaths: ["e2e/**"] }).testPaths).toEqual(["e2e/**"]);
    const write = (settings: unknown) => WriteSettingsVersion.safeParse({ base: null, note: "", settings }).success;
    expect(write({ ...DEFAULT_TEAM_SETTINGS, testPaths: [] })).toBe(true);
    expect(write(old)).toBe(false);
    for (const bad of [["/test/**"], ["{a,b}.test.ts"], "**/test/**", null]) {
      expect(write({ ...DEFAULT_TEAM_SETTINGS, testPaths: bad }), JSON.stringify(bad)).toBe(false);
    }
  });

  it("the default testPaths match the test files and not the code files, with globRegex as the pick matches them", () => {
    const regexes = DEFAULT_TEAM_SETTINGS.testPaths.map(globRegex);
    const test = (path: string) => regexes.some((re) => re.test(path));
    for (const path of ["test/ci.sh", "packages/runner/test/x.ts", "src/a.test.ts", "tests/b.py", "pkg/c_test.go", "test_d.py"]) {
      expect(test(path), path).toBe(true);
    }
    for (const path of ["src/testing/harness.ts", "packages/runner/src/handoff-shape.ts"]) expect(test(path), path).toBe(false);
  });

  it("reads a version with no skimMaxLines key with 50, and a write needs a whole number of 0 or more", () => {
    const { skimMaxLines: _m, ...old } = DEFAULT_TEAM_SETTINGS;
    expect(DEFAULT_TEAM_SETTINGS.skimMaxLines).toBe(50);
    expect(StoredTeamSettings.parse(old).skimMaxLines).toBe(50);
    expect(StoredTeamSettings.parse({ ...old, skimMaxLines: 120 }).skimMaxLines).toBe(120);
    const write = (settings: unknown) => WriteSettingsVersion.safeParse({ base: null, note: "", settings }).success;
    expect(write({ ...DEFAULT_TEAM_SETTINGS, skimMaxLines: 0 })).toBe(true);
    expect(write({ ...DEFAULT_TEAM_SETTINGS, skimMaxLines: 2_147_483_647 })).toBe(true);
    expect(write(old)).toBe(false);
    for (const bad of [-1, 12.5, 2_147_483_648, "50", null]) {
      expect(write({ ...DEFAULT_TEAM_SETTINGS, skimMaxLines: bad }), String(bad)).toBe(false);
    }
  });

  it("reads a version with no maxHandoffRounds key with 2, and a write needs a whole number of 0 or more", () => {
    const { maxHandoffRounds: _r, ...old } = DEFAULT_TEAM_SETTINGS;
    expect(DEFAULT_TEAM_SETTINGS.maxHandoffRounds).toBe(2);
    expect(StoredTeamSettings.parse(old).maxHandoffRounds).toBe(2);
    expect(StoredTeamSettings.parse({ ...old, maxHandoffRounds: 5 }).maxHandoffRounds).toBe(5);
    const write = (settings: unknown) => WriteSettingsVersion.safeParse({ base: null, note: "", settings }).success;
    expect(write({ ...DEFAULT_TEAM_SETTINGS, maxHandoffRounds: 0 })).toBe(true);
    expect(write(old)).toBe(false);
    for (const bad of [-1, 1.5, 2_147_483_648, "2", null]) {
      expect(write({ ...DEFAULT_TEAM_SETTINGS, maxHandoffRounds: bad }), String(bad)).toBe(false);
    }
  });

  it("reads a version with no runModels key with {}, and a write needs a known kind, a model or null, and an Effort or null", () => {
    const { runModels: _r, ...old } = DEFAULT_TEAM_SETTINGS;
    expect(DEFAULT_TEAM_SETTINGS.runModels).toEqual({});
    expect(StoredTeamSettings.parse(old).runModels).toEqual({});
    expect(StoredTeamSettings.parse(old).runModels).not.toBe(DEFAULT_TEAM_SETTINGS.runModels);
    const stored = { dev: { model: "claude-opus-5-5", effort: "high" } };
    expect(StoredTeamSettings.parse({ ...old, runModels: stored }).runModels).toEqual(stored);
    const write = (settings: unknown) => WriteSettingsVersion.safeParse({ base: null, note: "", settings }).success;
    expect(write(old)).toBe(false);
    expect(write({ ...DEFAULT_TEAM_SETTINGS, runModels: {} })).toBe(true);
    expect(write({ ...DEFAULT_TEAM_SETTINGS, runModels: stored })).toBe(true);
    expect(write({ ...DEFAULT_TEAM_SETTINGS, runModels: { scoping: { model: null, effort: "max" }, chat: { model: "claude-haiku-5-5", effort: null } } })).toBe(true);
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      expect(write({ ...DEFAULT_TEAM_SETTINGS, runModels: { dev: { model: null, effort } } }), effort).toBe(true);
    }
    for (const bad of [
      { dev: { model: null, effort: "huge" } },
      { dev: { model: null, effort: 3 } },
      { dev: { model: "", effort: null } },
      { dev: { model: "claude-opus-5-5" } },
      { dev: { model: null, effort: null, extra: 1 } },
      { nope: { model: null, effort: "low" } },
      { dev: null },
      [],
      null,
    ]) {
      expect(write({ ...DEFAULT_TEAM_SETTINGS, runModels: bad }), JSON.stringify(bad)).toBe(false);
    }
  });

  // WT-954: the model kinds are the kinds whose turns read run_models. The supervisor does not read run_models, and
  // the runner does not start a review run.
  it("a write refuses an entry of ops or review, and the index exports MODEL_KINDS", () => {
    expect(MODEL_KINDS).toEqual(["scoping", "dev", "handoff", "merge", "answer", "chat", "check"]);
    expect(index.MODEL_KINDS).toBe(MODEL_KINDS);
    const write = (settings: unknown) => WriteSettingsVersion.safeParse({ base: null, note: "", settings });
    for (const kind of ["ops", "review"]) {
      const res = write({ ...DEFAULT_TEAM_SETTINGS, runModels: { [kind]: { model: "claude-haiku-5-5", effort: null } } });
      expect(res.success, kind).toBe(false);
      expect(res.error!.issues.map((i) => i.path.join("."))).toEqual(["settings.runModels"]);
    }
    for (const kind of MODEL_KINDS) {
      expect(write({ ...DEFAULT_TEAM_SETTINGS, runModels: { [kind]: { model: "claude-haiku-5-5", effort: null } } }).success, kind).toBe(true);
    }
  });

  // WT-954: an entry with no model and no effort is the same as no entry, so a write refuses it. A write trims the model.
  it("a write refuses an entry with two nulls or a blank model, and trims the model", () => {
    const write = (runModels: unknown) => WriteSettingsVersion.safeParse({ base: null, note: "", settings: { ...DEFAULT_TEAM_SETTINGS, runModels } });
    expect(write({ dev: { model: null, effort: null } }).error!.issues.map((i) => i.path.join("."))).toEqual(["settings.runModels.dev"]);
    expect(write({ dev: { model: "   ", effort: "low" } }).error!.issues.map((i) => i.path.join("."))).toEqual(["settings.runModels.dev.model"]);
    expect(write({ dev: { model: " m ", effort: null } }).data!.settings.runModels).toEqual({ dev: { model: "m", effort: null } });
  });

  // ADR 0036, Read: a read drops a key that the schema does not name. In runModels, the read drops the entry of a kind
  // that is not a model kind, and an entry that a write refuses, so an old version still reads.
  it("a read drops a stored entry of an unknown kind, of ops, or with two nulls, and keeps the other entries", () => {
    const dev = { model: "y", effort: null };
    expect(StoredTeamSettings.parse({ runModels: { gone: { model: "x", effort: null }, dev } }).runModels).toEqual({ dev });
    expect(
      StoredTeamSettings.parse({
        runModels: { ops: { model: "x", effort: null }, chat: { model: null, effort: null }, check: { model: "", effort: "low" }, merge: "x", dev },
      }).runModels,
    ).toEqual({ dev });
    const version = { id: "v", team: "WT", number: 1, note: "", createdAt: "2026-11-14T00:00:00.000Z" };
    expect(SettingsVersion.parse({ ...version, settings: { runModels: { review: { model: "x", effort: null }, dev } } }).settings.runModels).toEqual({ dev });
    expect(StoredTeamSettings.safeParse({ runModels: null }).success).toBe(false);
  });

  it("REQUIRED_HOLD_PATHS is the default merge_hold_paths, and the index exports it", () => {
    expect(REQUIRED_HOLD_PATHS).toEqual(DEFAULT_TEAM_SETTINGS.mergeHoldPaths);
    expect(index.REQUIRED_HOLD_PATHS).toBe(REQUIRED_HOLD_PATHS);
    expect(index.missingHoldPaths).toBe(missingHoldPaths);
  });

  it("missingHoldPaths keeps an entry for the same glob or a wider glob, and names a missing entry", () => {
    // The same globs.
    expect(missingHoldPaths(REQUIRED_HOLD_PATHS)).toEqual([]);
    // A wider glob.
    expect(missingHoldPaths(["**"])).toEqual([]);
    expect(missingHoldPaths(["docs/**", ".github/**", ".devcontainer/**", "packages/**"])).toEqual([]);
    const rest = REQUIRED_HOLD_PATHS.filter((p) => !p.startsWith("packages/runner/src/"));
    expect(missingHoldPaths([...rest, "packages/runner/src/**"])).toEqual([]);
    // A missing entry, in the order of REQUIRED_HOLD_PATHS.
    const dropped = REQUIRED_HOLD_PATHS.filter((p) => p !== "packages/runner/src/gate.ts" && p !== "docs/adrs/**");
    expect(missingHoldPaths(dropped)).toEqual(["docs/adrs/**", "packages/runner/src/gate.ts"]);
    expect(missingHoldPaths([])).toEqual(REQUIRED_HOLD_PATHS);
    // Each caller of createBundleWriter in the api is a default hold path (ADR 0036, Hold paths): the seed and the import.
    const callers = ["packages/api/src/bundle-seed.ts", "packages/api/src/bundle-import.ts"];
    expect(REQUIRED_HOLD_PATHS).toEqual(expect.arrayContaining(callers));
    expect(missingHoldPaths(REQUIRED_HOLD_PATHS.filter((p) => !callers.includes(p)))).toEqual(callers);
    // A narrower glob does not keep an entry: one * does not reach a path under a subdir of docs/adrs. A wider glob does.
    const narrow = (glob: string) => missingHoldPaths([...REQUIRED_HOLD_PATHS.filter((p) => p !== "docs/adrs/**"), glob]);
    expect(narrow("docs/adrs/*")).toEqual(["docs/adrs/**"]);
    expect(narrow("docs/adrs/**/*.md")).toEqual(["docs/adrs/**"]);
    expect(narrow("docs/adrs/x/**")).toEqual(["docs/adrs/**"]);
    expect(narrow("docs/*/**")).toEqual([]);
    // A glob that matches the entry and a path of 1-char segments, but not a path with a long name or a deep path.
    expect(narrow("docs/adrs/?**/?")).toEqual(["docs/adrs/**"]);
    const narrowGithub = (glob: string) => missingHoldPaths([...REQUIRED_HOLD_PATHS.filter((p) => p !== ".github/**"), glob]);
    expect(narrowGithub(".github/?**/?")).toEqual([".github/**"]);
    const dirs = REQUIRED_HOLD_PATHS.filter((p) => p.endsWith("/**"));
    expect(missingHoldPaths([...REQUIRED_HOLD_PATHS.filter((p) => !p.endsWith("/**")), "**/?**/?"])).toEqual(dirs);
  });

  // ADR 0036, Team: the defaults depend on the team (WT-1070).
  it("defaultTeamSettings gives DEFAULT_TEAM_SETTINGS for WT, and the CI and devcontainer hold paths and no full review path for another team", () => {
    expect(defaultTeamSettings("WT")).toEqual(DEFAULT_TEAM_SETTINGS);
    expect(defaultTeamSettings("WT").mergeHoldPaths).not.toBe(DEFAULT_TEAM_SETTINGS.mergeHoldPaths);
    for (const team of ["NS", "ACME"]) {
      expect(defaultTeamSettings(team)).toEqual({ ...DEFAULT_TEAM_SETTINGS, mergeHoldPaths: [".github/**", ".devcontainer/**"], fullReviewPaths: [] });
      expect(TeamSettings.parse(defaultTeamSettings(team))).toEqual(defaultTeamSettings(team));
    }
    expect(index.defaultTeamSettings).toBe(defaultTeamSettings);
  });

  // ADR 0036, Read: a missing key gets the default of the team of the version, and a stored value stays.
  it("reads a stored version with no value for a key with the default of its team, and a stored value as it is", () => {
    const { mergeHoldPaths: _h, fullReviewPaths: _f, ...old } = DEFAULT_TEAM_SETTINGS;
    const version = { id: "v", number: 1, note: "", createdAt: "2026-11-14T00:00:00.000Z" };
    // WT v1 has no fullReviewPaths: it keeps the WT list.
    expect(SettingsVersion.parse({ ...version, team: "WT", settings: old }).settings).toEqual(DEFAULT_TEAM_SETTINGS);
    expect(storedTeamSettings("WT", old)).toEqual(DEFAULT_TEAM_SETTINGS);
    // Another team with no value gets its defaults.
    expect(SettingsVersion.parse({ ...version, team: "NS", settings: old }).settings).toEqual(defaultTeamSettings("NS"));
    expect(storedTeamSettings("NS", old)).toEqual(defaultTeamSettings("NS"));
    expect(storedTeamSettings("NS", {})).toEqual(defaultTeamSettings("NS"));
    // NS v1 holds the WT lists: they stay.
    expect(SettingsVersion.parse({ ...version, team: "NS", settings: DEFAULT_TEAM_SETTINGS }).settings).toEqual(DEFAULT_TEAM_SETTINGS);
    expect(storedTeamSettings("NS", DEFAULT_TEAM_SETTINGS)).toEqual(DEFAULT_TEAM_SETTINGS);
    expect(storedTeamSettings("NS", { ...old, fullReviewPaths: ["src/**"] }).fullReviewPaths).toEqual(["src/**"]);
    // A bad value still fails the read.
    expect(() => storedTeamSettings("NS", { mergeHoldPaths: "x" })).toThrow();
    expect(SettingsVersion.safeParse({ ...version, team: "NS", settings: null }).success).toBe(false);
  });
});
