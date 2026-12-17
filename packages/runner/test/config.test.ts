import { ApiRequestError, DEFAULT_TEAM_SETTINGS, defaultTeamSettings, mergeVerdict, NO_SETTINGS_VERSION_ERROR, type SettingsVersion, type TeamSettings } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { createTeamSettings, fixedSettings, maxRunsFlag } from "../src/config.ts";
import { teamHandoffShape } from "../src/handoff-shape.ts";
import { handoffPrompt } from "../src/prompts.ts";
import { deferred, settingsVersion as version } from "./fakes.ts";
import { FIXTURE_BLOCKS, FIXTURE_TABLE } from "../../contract/src/handoff-fixture.ts";

// The handoff config of the test fixture: a bundle version gives it.
const CONFIG = { table: FIXTURE_TABLE, blocks: FIXTURE_BLOCKS };

// The fake api of the settings: each read gives the next answer, and the last answer after that.
function fakeApi(...answers: (SettingsVersion | Error)[]) {
  let reads = 0;
  const read = async () => {
    const answer = answers[Math.min(reads, answers.length - 1)]!;
    reads += 1;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { read, reads: () => reads };
}

// The 404 of GET /teams/:team/settings for a team with no settings version.
const notFound = () => new ApiRequestError(404, { error: NO_SETTINGS_VERSION_ERROR });

function holder(api: ReturnType<typeof fakeApi>, maxRuns?: number, team = "WT") {
  const lines: string[] = [];
  const settings = createTeamSettings({ team, read: api.read, maxRuns, log: (line) => lines.push(line) });
  return { settings, lines };
}

describe("the settings of the team", () => {
  it("at the start, uses the version of the team and gives each setting with store vN as its source", async () => {
    const { settings } = holder(fakeApi(version(3, { mergeMain: "always", autoMerge: "rules", mergeHoldPaths: ["docs/**", "Makefile"], fullReviewPaths: ["src/gate.ts"], outputProofThreshold: 0.7, skimMaxLines: 120, releaseCheckWrites: true, maxRuns: 3, linearProject: "5f0c1a2b3c4d", runModels: { chat: { model: null, effort: "low" }, dev: { model: "claude-opus-5-5", effort: "high" } } })));
    expect(await settings.start()).toEqual([
      "merge_main: always (store v3)",
      "handoff_after_dev: auto (store v3)",
      "dev_after_scoping: manual (store v3)",
      "auto_merge: rules (store v3)",
      "merge_hold_paths: docs/**, Makefile (store v3)",
      "full_review_paths: src/gate.ts (store v3)",
      "test_paths: **/test/**, **/tests/**, **/__tests__/**, **/spec/**, **/*.test.*, **/*.spec.*, **/*_test.*, **/test_*.* (store v3)",
      "output_proof_threshold: 0.7 (store v3)",
      "light_review_threshold: 0.8 (store v3)",
      "skim_max_lines: 120 (store v3)",
      "max_handoff_rounds: 2 (store v3)",
      "run_models: dev claude-opus-5-5/high, chat default/low (store v3)",
      "release_check_writes: true (store v3)",
      "max_open_prs: 4 (store v3)",
      "linear_project: 5f0c1a2b3c4d (store v3)",
      "linear_team: team key (store v3)",
      "max_runs: 3 (store v3)",
    ]);
    expect(settings.current()).toMatchObject({ mergeMain: "always", autoMerge: "rules", releaseCheckWrites: true, maxRuns: 3 });
  });

  it("at the start, uses DEFAULT_TEAM_SETTINGS when the team has no version (404)", async () => {
    const { settings } = holder(fakeApi(notFound()));
    expect(await settings.start()).toEqual([
      "merge_main: conflicts (default: no settings version)",
      "handoff_after_dev: auto (default: no settings version)",
      "dev_after_scoping: manual (default: no settings version)",
      "auto_merge: never (default: no settings version)",
      `merge_hold_paths: ${DEFAULT_TEAM_SETTINGS.mergeHoldPaths.join(", ")} (default: no settings version)`,
      `full_review_paths: ${DEFAULT_TEAM_SETTINGS.fullReviewPaths.join(", ")} (default: no settings version)`,
      `test_paths: ${DEFAULT_TEAM_SETTINGS.testPaths.join(", ")} (default: no settings version)`,
      "output_proof_threshold: 0.8 (default: no settings version)",
      "light_review_threshold: 0.8 (default: no settings version)",
      "skim_max_lines: 50 (default: no settings version)",
      "max_handoff_rounds: 2 (default: no settings version)",
      "run_models: none (default: no settings version)",
      "release_check_writes: false (default: no settings version)",
      "max_open_prs: 4 (default: no settings version)",
      "linear_project: whole team (default: no settings version)",
      "linear_team: team key (default: no settings version)",
      "max_runs: 5 (default: no settings version)",
    ]);
    expect(settings.current()).toEqual(DEFAULT_TEAM_SETTINGS);
  });

  it("at the start, uses defaultTeamSettings of another team when it has no version (404)", async () => {
    const { settings } = holder(fakeApi(notFound()), undefined, "NS");
    const lines = await settings.start();
    expect(lines).toContain("merge_hold_paths: .github/**, .devcontainer/** (default: no settings version)");
    expect(lines).toContain("full_review_paths: none (default: no settings version)");
    expect(settings.current()).toEqual(defaultTeamSettings("NS"));
    expect(settings.current()).toEqual({ ...DEFAULT_TEAM_SETTINGS, mergeHoldPaths: [".github/**", ".devcontainer/**"], fullReviewPaths: [] });
  });

  it("keeps the defaults of another team on a refresh that gets the 404 of no settings version again, with no change and no log line", async () => {
    const { settings, lines } = holder(fakeApi(notFound()), undefined, "NS");
    await settings.start();
    const changes: TeamSettings[] = [];
    settings.onChange((next) => changes.push(next));
    await settings.refresh();
    expect(settings.current()).toEqual(defaultTeamSettings("NS"));
    expect(changes).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("at the start, throws on another error of the read, so the runner does not start", async () => {
    for (const err of [new ApiRequestError(500, { error: "db down" }), new ApiRequestError(401, null), new Error("fetch failed")]) {
      await expect(holder(fakeApi(err)).settings.start()).rejects.toBe(err);
    }
  });

  it("at the start, throws on a 404 that is not the 404 of no settings version, for example of an api with no settings route", async () => {
    const err = new ApiRequestError(404, { error: "not found" });
    await expect(holder(fakeApi(err)).settings.start()).rejects.toBe(err);
  });

  it("versionId gives the id of the version that the values come from: null for the defaults, the new id after a read, and the last id after a failed read", async () => {
    const { settings } = holder(fakeApi(notFound(), version(1), version(2, { runModels: { dev: { model: null, effort: "max" } } }), new Error("down")));
    await settings.start();
    expect(settings.versionId()).toBeNull();
    await settings.refresh();
    expect(settings.versionId()).toBe(version(1).id);
    await settings.refresh();
    expect(settings.versionId()).toBe(version(2).id);
    expect(settings.current().runModels).toEqual({ dev: { model: null, effort: "max" } });
    await settings.refresh();
    expect(settings.versionId()).toBe(version(2).id);
    expect(fixedSettings("WT").versionId()).toBeNull();
  });

  it("on a read again, keeps the values of the version and logs a failed read for the 404 of no settings version", async () => {
    const api = fakeApi(version(1), version(2, { autoMerge: "rules" }), notFound());
    const { settings, lines } = holder(api);
    await settings.start();
    await settings.refresh();
    const changes: TeamSettings[] = [];
    settings.onChange((next) => changes.push(next));
    lines.length = 0;
    await settings.refresh();
    expect(settings.current().autoMerge).toBe("rules");
    expect(lines).toEqual(["settings: the read failed, so the runner keeps the values of store v2: the api gives no settings version"]);
    expect(changes).toEqual([]);
  });

  it("on a read again, keeps the values and logs a failed read for a 404 that is not the 404 of no settings version", async () => {
    const api = fakeApi(version(2, { autoMerge: "rules" }), new ApiRequestError(404, { error: "not found" }));
    const { settings, lines } = holder(api);
    await settings.start();
    await settings.refresh();
    expect(settings.current().autoMerge).toBe("rules");
    expect(lines).toEqual(["settings: the read failed, so the runner keeps the values of store v2: not found"]);
  });

  it("says none for an empty merge_hold_paths, an empty full_review_paths and an empty test_paths", async () => {
    const { settings } = holder(fakeApi(version(1, { mergeHoldPaths: [], fullReviewPaths: [], testPaths: [] })));
    const lines = await settings.start();
    expect(lines).toContain("merge_hold_paths: none (store v1)");
    expect(lines).toContain("full_review_paths: none (store v1)");
    expect(lines).toContain("test_paths: none (store v1)");
  });

  it("gives the test_paths of a new version to the next pick of a handoff shape: the count of the code lines and the size rule", async () => {
    const api = fakeApi(version(1, {}), version(2, { testPaths: ["e2e/**"] }), version(3, { testPaths: ["docs/**"] }));
    const { settings, lines } = holder(api);
    await settings.start();
    const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async () => ({ model: "jev@1", pOutput: 0.9, pLight: 0.5 })) };
    const lineCounts = async () => ({
      files: [
        { path: "src/a.ts", added: 30, removed: 10 },
        { path: "e2e/a.spec.ts", added: 120, removed: 0 },
      ],
      paths: ["src/a.ts", "e2e/a.spec.ts"],
    });
    const pick = teamHandoffShape({ jev, settings: settings.current, lineCounts, log: () => {} });
    const input = { fullHandoff: false, worktree: "/wt", base: "origin/main", table: FIXTURE_TABLE, title: "t", description: "d" };
    // The default **/*.spec.* matches e2e/a.spec.ts.
    expect(await pick("run1", input)).toMatchObject({ review: "skim", reviewReason: "size", codeLines: 40, testLines: 120 });
    await settings.refresh();
    expect(lines).toEqual(["settings: store v2, 1 value changed", "settings: test_paths: e2e/** (store v2)"]);
    expect(await pick("run2", input)).toMatchObject({ review: "skim", reviewReason: "size", codeLines: 40, testLines: 120 });
    // No glob matches e2e/a.spec.ts: its lines count as code, over the limit of the size rule.
    await settings.refresh();
    expect(await pick("run3", input)).toMatchObject({ review: "full", reviewReason: "jev-unsure", codeLines: 160, testLines: 0 });
  });

  it("gives the full_review_paths of a new version to the next pick of a handoff shape, and logs it", async () => {
    const api = fakeApi(version(1, { fullReviewPaths: [] }), version(2, { fullReviewPaths: ["src/*.ts"] }));
    const { settings, lines } = holder(api);
    await settings.start();
    const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async () => ({ model: "jev@1", pOutput: 0.9, pLight: 0.9 })) };
    const lineCounts = async () => ({ files: [{ path: "src/a.ts", added: 60, removed: 0 }], paths: ["src/a.ts"] });
    const pick = teamHandoffShape({ jev, settings: settings.current, lineCounts, log: () => {} });
    const input = { fullHandoff: false, worktree: "/wt", base: "origin/main", table: FIXTURE_TABLE, title: "t", description: "d" };
    expect(await pick("run1", input)).toMatchObject({ review: "light", reviewReason: "jev", reviewPaths: [] });
    await settings.refresh();
    expect(lines).toEqual(["settings: store v2, 1 value changed", "settings: full_review_paths: src/*.ts (store v2)"]);
    expect(await pick("run2", input)).toMatchObject({ review: "full", reviewReason: "review-path", reviewPaths: ["src/a.ts"] });
  });

  it("gives rule 4 of a handoff shape the full_review_paths, not the merge_hold_paths", async () => {
    const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async () => ({ model: "jev@1", pOutput: 0.9, pLight: 0.9 })) };
    // Over the skimMaxLines of the settings, so the size rule does not apply.
    const lineCounts = async () => ({ files: [{ path: "docs/a.md", added: 60, removed: 0 }], paths: ["docs/a.md"] });
    const input = { fullHandoff: false, worktree: "/wt", base: "origin/main", table: FIXTURE_TABLE, title: "t", description: "d" };
    const hold = fixedSettings("WT", { mergeHoldPaths: ["docs/**"], fullReviewPaths: [] });
    expect(await teamHandoffShape({ jev, settings: hold.current, lineCounts, log: () => {} })("run1", input)).toMatchObject({ review: "light", reviewReason: "jev", reviewPaths: [] });
    const review = fixedSettings("WT", { mergeHoldPaths: [], fullReviewPaths: ["docs/**"] });
    expect(await teamHandoffShape({ jev, settings: review.current, lineCounts, log: () => {} })("run2", input)).toMatchObject({ review: "full", reviewReason: "review-path", reviewPaths: ["docs/a.md"] });
  });

  it("puts the --max-runs flag over max_runs of the store, and gives the flag as the source", async () => {
    const api = fakeApi(version(1, { maxRuns: 3 }), version(2, { maxRuns: 9 }));
    const { settings, lines } = holder(api, 7);
    expect((await settings.start()).at(-1)).toBe("max_runs: 7 (flag --max-runs)");
    expect(settings.current().maxRuns).toBe(7);
    const changes: number[] = [];
    settings.onChange((next) => changes.push(next.maxRuns));
    await settings.refresh();
    expect(settings.current().maxRuns).toBe(7);
    // A value that the flag hides does not count as changed.
    expect(lines).toEqual(["settings: store v2 (no value changed)"]);
    expect(changes).toEqual([]);
    expect((await holder(fakeApi(notFound()), 2).settings.start()).at(-1)).toBe("max_runs: 2 (flag --max-runs)");
  });

  it("reads the --max-runs flag as a whole number of 1 or more", () => {
    expect(maxRunsFlag(undefined)).toBeUndefined();
    expect(maxRunsFlag("7")).toBe(7);
    for (const flag of ["0", "-1", "1.5", "", "x", "1e2"]) {
      expect(() => maxRunsFlag(flag), flag).toThrow("--max-runs must be a whole number of 1 or more.");
    }
  });

  it("gives the thresholds of a new version to the next pick of a handoff shape", async () => {
    const api = fakeApi(version(1), version(2, { outputProofThreshold: 0.6, lightReviewThreshold: 0.65 }));
    const { settings, lines } = holder(api);
    await settings.start();
    const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async () => ({ model: "jev@1", pOutput: 0.7, pLight: 0.7 })) };
    // Over the skimMaxLines of the settings, so the size rule does not apply.
    const lineCounts = async () => ({ files: [{ path: "a.ts", added: 60, removed: 0 }], paths: ["a.ts"] });
    const pick = teamHandoffShape({ jev, settings: settings.current, lineCounts, log: () => {} });
    const input = { fullHandoff: false, worktree: "/wt", base: "origin/main", table: FIXTURE_TABLE, title: "t", description: "d" };
    expect(await pick("run1", input)).toMatchObject({ proof: "shots", review: "full", outputThreshold: 0.8, lightThreshold: 0.8 });
    await settings.refresh();
    expect(lines).toEqual(["settings: store v2, 2 values changed", "settings: output_proof_threshold: 0.6 (store v2)", "settings: light_review_threshold: 0.65 (store v2)"]);
    expect(await pick("run2", input)).toMatchObject({ proof: "output", review: "light", outputThreshold: 0.6, lightThreshold: 0.65 });
  });

  it("gives the skimMaxLines of a new version to the next pick of a handoff shape, and logs it as skim_max_lines", async () => {
    const api = fakeApi(version(1), version(2, { skimMaxLines: 80 }));
    const { settings, lines } = holder(api);
    await settings.start();
    const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async () => ({ model: "jev@1", pOutput: 0.9, pLight: 0.5 })) };
    // Over 50 and at most 80.
    const lineCounts = async () => ({ files: [{ path: "a.ts", added: 70, removed: 10 }], paths: ["a.ts"] });
    const pick = teamHandoffShape({ jev, settings: settings.current, lineCounts, log: () => {} });
    const input = { fullHandoff: false, worktree: "/wt", base: "origin/main", table: FIXTURE_TABLE, title: "t", description: "d" };
    expect(await pick("run1", input)).toMatchObject({ review: "full", reviewReason: "jev-unsure", skimMaxLines: 50, reviewPaths: [], codeLines: 80, testLines: 0 });
    await settings.refresh();
    expect(lines).toEqual(["settings: store v2, 1 value changed", "settings: skim_max_lines: 80 (store v2)"]);
    expect(await pick("run2", input)).toMatchObject({ review: "skim", reviewReason: "size", skimMaxLines: 80 });
  });

  // WT-921: the shape records the round cap at the pick, and the first message of the run gives it.
  it("gives the maxHandoffRounds of a new version to the shape and the instructions of the next handoff run", async () => {
    const api = fakeApi(version(1), version(2, { maxHandoffRounds: 4 }));
    const { settings, lines } = holder(api);
    await settings.start();
    const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async () => ({ model: "jev@1", pOutput: 0.9, pLight: 0.9 })) };
    const lineCounts = async () => ({ files: [{ path: "a.ts", added: 70, removed: 10 }], paths: ["a.ts"] });
    const pick = teamHandoffShape({ jev, settings: settings.current, lineCounts, log: () => {} });
    const input = { fullHandoff: false, worktree: "/wt", base: "origin/main", table: FIXTURE_TABLE, title: "t", description: "d" };
    const before = await pick("run1", input);
    expect(before).toMatchObject({ review: "light", maxRounds: 2 });
    expect(handoffPrompt(42, { ...before, maxRounds: before.maxRounds! }, CONFIG)).toContain("Fix for 2 rounds at most.");
    await settings.refresh();
    expect(lines).toEqual(["settings: store v2, 1 value changed", "settings: max_handoff_rounds: 4 (store v2)"]);
    const after = await pick("run2", input);
    expect(after).toMatchObject({ review: "light", maxRounds: 4 });
    const prompt = handoffPrompt(42, { ...after, maxRounds: after.maxRounds! }, CONFIG);
    expect(prompt).toContain("Cap: 4.");
    expect(prompt).toContain("Fix for 4 rounds at most.");
    expect(prompt).not.toMatch(/\b2 rounds\b/);
    // The user override and the safe shape record the cap too.
    expect(await pick("run3", { ...input, fullHandoff: true })).toMatchObject({ proofReason: "user", maxRounds: 4 });
    expect(await teamHandoffShape({ jev: undefined, settings: settings.current, log: () => {} })("run4", input)).toMatchObject({ proofReason: "no-jev", maxRounds: 4 });
  });

  it("on a read again, logs the version line, then one line for each changed setting with the new version, and calls the listeners", async () => {
    const api = fakeApi(version(1), version(2, { autoMerge: "rules", mergeHoldPaths: ["docs/**"], maxRuns: 2 }), version(3, { autoMerge: "rules", mergeHoldPaths: ["docs/**"], maxRuns: 2 }));
    const { settings, lines } = holder(api);
    await settings.start();
    const changes: [TeamSettings, TeamSettings][] = [];
    settings.onChange((next, prev) => changes.push([next, prev]));
    await settings.refresh();
    expect(lines).toEqual(["settings: store v2, 3 values changed", "settings: auto_merge: rules (store v2)", "settings: merge_hold_paths: docs/** (store v2)", "settings: max_runs: 2 (store v2)"]);
    expect(settings.current()).toMatchObject({ autoMerge: "rules", mergeHoldPaths: ["docs/**"], maxRuns: 2 });
    expect(changes).toEqual([[settings.current(), DEFAULT_TEAM_SETTINGS]]);
    // A new version with the same values logs only the version line, and calls no listener.
    lines.length = 0;
    await settings.refresh();
    expect(lines).toEqual(["settings: store v3 (no value changed)"]);
    expect(changes).toHaveLength(1);
    // The same version again, for example on a ready of the stream, logs nothing.
    lines.length = 0;
    await settings.refresh();
    expect(lines).toEqual([]);
    expect(changes).toHaveLength(1);
  });

  it("on the first read of a version after the defaults, logs the version line, also when the version has the default values", async () => {
    const { settings, lines } = holder(fakeApi(notFound(), version(1), version(2, { mergeMain: "always" })));
    await settings.start();
    const changes: TeamSettings[] = [];
    settings.onChange((next) => changes.push(next));
    await settings.refresh();
    expect(lines).toEqual(["settings: store v1 (no value changed)"]);
    expect(changes).toEqual([]);
    lines.length = 0;
    await settings.refresh();
    expect(lines).toEqual(["settings: store v2, 1 value changed", "settings: merge_main: always (store v2)"]);
    expect(changes).toHaveLength(1);
  });

  it("keeps the last values when a read again fails, logs the error, and reads on the next change", async () => {
    const api = fakeApi(version(4, { mergeMain: "always" }), new ApiRequestError(500, { error: "db down" }), version(5, { mergeMain: "never" }));
    const { settings, lines } = holder(api);
    await settings.start();
    await settings.refresh();
    expect(settings.current().mergeMain).toBe("always");
    expect(lines).toEqual(["settings: the read failed, so the runner keeps the values of store v4: db down"]);
    lines.length = 0;
    await settings.refresh();
    expect(settings.current().mergeMain).toBe("never");
    expect(lines).toEqual(["settings: store v5, 1 value changed", "settings: merge_main: never (store v5)"]);
  });

  it("reads again after a read in progress when a change comes during it, so the newest version wins", async () => {
    const first = deferred();
    const answers = [async () => (await first.promise, version(2, { autoMerge: "never" })), async () => version(3, { autoMerge: "rules" })];
    let reads = 0;
    const settings = createTeamSettings({ team: "WT", read: () => answers[reads++]!(), log: () => {} });
    const a = settings.refresh();
    const b = settings.refresh();
    const c = settings.refresh();
    first.resolve();
    await Promise.all([a, b, c]);
    expect(reads).toBe(2);
    expect(settings.current().autoMerge).toBe("rules");
  });

  it("reads the newest version for a refresh that comes in the microtasks after the end of a read", async () => {
    for (let n = 0; n <= 10; n += 1) {
      let stored = version(1, { autoMerge: "never" });
      const settings = createTeamSettings({ team: "WT", read: async () => stored, log: () => {} });
      const changes: TeamSettings[] = [];
      settings.onChange((next) => changes.push(next));
      const a = settings.refresh();
      stored = version(2, { autoMerge: "rules" });
      let ticks = Promise.resolve();
      for (let i = 0; i < n; i += 1) ticks = ticks.then(() => {});
      const b = ticks.then(() => settings.refresh());
      await Promise.all([a, b]);
      expect(settings.current().autoMerge, `after ${n} microtasks`).toBe("rules");
      expect(changes.at(-1)?.autoMerge, `after ${n} microtasks`).toBe("rules");
    }
  });

  it("fixedSettings keeps the default of a key with undefined", () => {
    expect(fixedSettings("WT", { maxRuns: undefined, mergeMain: "never" }).current()).toEqual({ ...DEFAULT_TEAM_SETTINGS, mergeMain: "never" });
  });

  it("fixedSettings starts from the defaults of the team", () => {
    expect(fixedSettings("NS", { mergeMain: "never" }).current()).toEqual({ ...defaultTeamSettings("NS"), mergeMain: "never" });
    expect(fixedSettings("NS").current().fullReviewPaths).toEqual([]);
  });

  // A change to the merge rule, the merge check, the publish check, the test tools, the test PR file, the search
  // session, the push gate or the config of the runner goes to a person.
  it("holds a PR that touches the merge rule, the merge check, the publish check, the test tools, the test PR file, the search session, the push gate or the config under the default hold paths", () => {
    const head = "a".repeat(40);
    const id = "00000000-0000-4000-8000-000000000000";
    const round = { id, repo: "o/r", pr: 1, headSha: head, reviewerRunId: id, coversSha: head, findings: [], createdAt: "2026-10-31T00:00:00.000Z" };
    for (const file of ["packages/contract/src/merge.ts", "packages/runner/src/gate.ts", "packages/runner/src/config.ts", "packages/runner/src/merge-check.ts", "packages/runner/src/publish-check.ts", "packages/runner/src/test-tools.ts", "packages/runner/src/test-pr.ts", "packages/runner/src/pr-url.ts", "packages/runner/src/search.ts"]) {
      const verdict = mergeVerdict({
        pr: { base: "main", defaultBranch: "main", draft: false, state: "OPEN", headSha: head, mergeable: true },
        checks: [{ name: "test", conclusion: "success" }],
        round,
        reviewer: { status: "done", handedBack: false },
        ownCommits: [],
        files: ["packages/runner/src/runner.ts", file],
        openQuestions: 0,
        config: { autoMerge: "rules", holdPaths: [...DEFAULT_TEAM_SETTINGS.mergeHoldPaths] },
      });
      expect(verdict).toEqual({ decision: "hold", reasons: [`the PR touches hold paths: ${file}`] });
    }
  });
});
