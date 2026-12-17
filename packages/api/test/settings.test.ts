import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createSettingsWriter, DEFAULT_TEAM_SETTINGS, defaultTeamSettings, NO_SETTINGS_VERSION_ERROR, type SettingsVersion, type TeamSettings } from "@watchtower/contract";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { setup, TOKEN } from "./helpers.ts";

// The check files of the Hold paths row of ADR 0036: the files of the write check of the settings and of the bundles.
const CHECK_FILES = [
  "packages/runner/src/tools.ts",
  "packages/runner/src/handoff-tools.ts",
  "packages/runner/src/answer-tools.ts",
  "packages/runner/src/issue-tools.ts",
  "packages/runner/src/scoping-tools.ts",
  "packages/runner/src/ops-tools.ts",
  "packages/runner/src/mcp-servers.ts",
  "packages/runner/src/run-env.ts",
  "packages/contract/src/client.ts",
  "packages/contract/src/settings.ts",
  "packages/api/src/routes/settings.ts",
  "packages/api/src/routes/bundles.ts",
  "packages/api/src/bundle-seed.ts",
  "packages/runner/src/bundle.ts",
  "packages/runner/test/bundles.test.ts",
  "packages/runner/test/settings.test.ts",
];

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

// The settings of WT version 1, as the seed migration writes them, with the check files of ADR 0036.
const SEED: TeamSettings = {
  mergeMain: "conflicts",
  handoffAfterDev: "auto",
  devAfterScoping: "auto",
  autoMerge: "never",
  mergeHoldPaths: [
    "docs/adrs/**",
    ".github/**",
    ".devcontainer/**",
    "packages/api/migrations/**",
    "packages/contract/src/merge.ts",
    "packages/runner/src/gate.ts",
    "packages/runner/src/config.ts",
    "packages/runner/src/merge-check.ts",
    "packages/runner/src/publish-check.ts",
    "packages/runner/src/test-tools.ts",
    "packages/runner/src/pr-url.ts",
    "packages/runner/src/search.ts",
    "packages/runner/src/tools.ts",
    "packages/runner/src/handoff-tools.ts",
    "packages/runner/src/answer-tools.ts",
    "packages/runner/src/issue-tools.ts",
    "packages/runner/src/scoping-tools.ts",
    "packages/runner/src/ops-tools.ts",
    "packages/runner/src/mcp-servers.ts",
    "packages/runner/src/run-env.ts",
    "packages/contract/src/client.ts",
    "packages/contract/src/settings.ts",
    "packages/api/src/routes/settings.ts",
    "packages/api/src/routes/bundles.ts",
    "packages/api/src/bundle-seed.ts",
    "packages/runner/src/bundle.ts",
    "packages/runner/test/bundles.test.ts",
    "packages/runner/test/settings.test.ts",
  ],
  // The seed has no fullReviewPaths, no testPaths, no threshold keys, no skimMaxLines and no maxHandoffRounds: the read
  // gives the defaults (ADR 0036, Read).
  fullReviewPaths: [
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
  ],
  testPaths: ["**/test/**", "**/tests/**", "**/__tests__/**", "**/spec/**", "**/*.test.*", "**/*.spec.*", "**/*_test.*", "**/test_*.*"],
  maxRuns: 5,
  // The seed has no maxOpenPrs: the read gives the default.
  maxOpenPrs: 4,
  outputProofThreshold: 0.8,
  lightReviewThreshold: 0.8,
  skimMaxLines: 50,
  maxHandoffRounds: 2,
  // The seed has no runModels: the read gives {} (ADR 0036, Read).
  runModels: {},
  // The seed has no linearProject: the read gives null, the whole Linear team.
  linearProject: null,
  // The seed has no linearTeam: the read gives null, the Linear team of the team key.
  linearTeam: null,
};

const settings: TeamSettings = { ...DEFAULT_TEAM_SETTINGS, mergeHoldPaths: ["docs/adrs/**"] };

// The seed with the default hold paths: the hold paths that a WT save with autoMerge rules keeps. The seed has no
// packages/runner/src/test-pr.ts (ADR 0027) and no packages/api/src/bundle-import.ts: a later default hold path does
// not change version 1.
const RULES_SEED: TeamSettings = { ...SEED, mergeHoldPaths: [...DEFAULT_TEAM_SETTINGS.mergeHoldPaths] };

type Call = Awaited<ReturnType<typeof setup>>["call"];

// NS has no settings version after the migrations. Versions 1 and 2 of NS.
async function twoVersions(call: Call) {
  await call("POST", "/teams/NS/settings/versions", { base: null, note: "first", settings });
  return call("POST", "/teams/NS/settings/versions", { base: 1, note: "second", settings: { ...settings, autoMerge: "rules" } });
}

// The paths and messages of the issues of a 400.
const issues = (body: { issues?: { path: string; message: string }[] }) => (body.issues ?? []).map((i) => `${i.path}: ${i.message}`);

describe("team settings", () => {
  it("a new store gives WT version 1 with the seed settings of the migration", async () => {
    const { call } = await setup();
    const res = await call("GET", "/teams/WT/settings");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ team: "WT", number: 1, settings: SEED });
    expect((await call("GET", "/teams/WT/settings/versions")).body).toEqual([res.body]);
    expect((await call("GET", "/teams/WT/settings/versions/1")).body).toEqual(res.body);
  });

  it("WT version 1 and DEFAULT_TEAM_SETTINGS hold each check file of ADR 0036", async () => {
    const { call } = await setup();
    const seed: TeamSettings = (await call("GET", "/teams/WT/settings")).body.settings;
    for (const file of CHECK_FILES) {
      expect(seed.mergeHoldPaths).toContain(file);
      expect(DEFAULT_TEAM_SETTINGS.mergeHoldPaths).toContain(file);
    }
    expect(DEFAULT_TEAM_SETTINGS.mergeHoldPaths).not.toContain("watchtower.yaml");
    // Each check file is a file of the repo, so a hold path does not miss it.
    for (const file of CHECK_FILES) expect(existsSync(`${REPO_ROOT}${file}`), file).toBe(true);
  });

  it("a write with base null on a team with no version gives 201 and version 1 with the given settings", async () => {
    const { call } = await setup();
    const res = await call("POST", "/teams/NS/settings/versions", { base: null, note: "first", settings });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ team: "NS", number: 1, note: "first", settings });
    expect((await call("GET", "/teams/NS/settings")).body).toEqual(res.body);
    expect((await call("GET", "/teams/NS/settings/versions/1")).body).toEqual(res.body);
  });

  it("a write with base = the current number gives 201 and version base + 1 with the given settings", async () => {
    const { call } = await setup();
    const res = await twoVersions(call);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ team: "NS", number: 2, note: "second", settings: { ...settings, autoMerge: "rules" } });
    expect((await call("GET", "/teams/NS/settings")).body).toEqual(res.body);
    // Newest first. Version 1 does not change.
    const versions = (await call("GET", "/teams/NS/settings/versions")).body;
    expect(versions.map((v: { number: number }) => v.number)).toEqual([2, 1]);
    expect(versions[1].settings).toEqual(settings);
    // The versions of WT do not change.
    expect((await call("GET", "/teams/WT/settings")).body.number).toBe(1);
  });

  it("a write with another base gives 409 that names the current number", async () => {
    const { call } = await setup({ teams: ["NS", "AB"] });
    await twoVersions(call);
    for (const base of [null, 1, 3]) {
      const res = await call("POST", "/teams/NS/settings/versions", { base, note: "", settings: DEFAULT_TEAM_SETTINGS });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe("the current version of the settings of team NS is 2");
    }
    const res = await call("POST", "/teams/AB/settings/versions", { base: 1, note: "", settings });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("team AB has no settings version");
    expect((await call("GET", "/teams/NS/settings/versions")).body).toHaveLength(2);
  });

  it("a write of a team with no row gives 400 no team, and writes no version", async () => {
    const { call } = await setup();
    const res = await call("POST", "/teams/ZZ/settings/versions", { base: null, note: "", settings });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("no team ZZ");
    expect((await call("GET", "/teams/ZZ/settings/versions")).body).toEqual([]);
  });

  it("a write with settings equal to the current version gives 409 and no new version", async () => {
    const { call } = await setup();
    // The same values in another key order.
    const reordered = Object.fromEntries(Object.entries(SEED).reverse());
    const res = await call("POST", "/teams/WT/settings/versions", { base: 1, note: "again", settings: reordered });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("the settings are equal to the settings of version 1 of team WT");
    expect((await call("GET", "/teams/WT/settings/versions")).body).toHaveLength(1);
    // Another order of the hold paths is another value.
    const other = { ...SEED, mergeHoldPaths: [...SEED.mergeHoldPaths].reverse() };
    expect((await call("POST", "/teams/WT/settings/versions", { base: 1, note: "", settings: other })).status).toBe(201);
  });

  it("a write with a missing key, an unknown key, a bad value or a bad glob gives 400 that names the key", async () => {
    const { call } = await setup();
    const { maxRuns: _, ...missing } = settings;
    const { outputProofThreshold: _o, ...noOutput } = settings;
    const { lightReviewThreshold: _l, ...noLight } = settings;
    const { skimMaxLines: _m, ...noSkim } = settings;
    const { fullReviewPaths: _f, ...noReview } = settings;
    const { runModels: _r, ...noModels } = settings;
    const cases: [unknown, string][] = [
      [{ base: null, note: "", settings: missing }, "settings.maxRuns"],
      [{ base: null, note: "", settings: noOutput }, "settings.outputProofThreshold"],
      [{ base: null, note: "", settings: noLight }, "settings.lightReviewThreshold"],
      [{ base: null, note: "", settings: noSkim }, "settings.skimMaxLines"],
      [{ base: null, note: "", settings: noReview }, "settings.fullReviewPaths"],
      [{ base: null, note: "", settings: { ...settings, fullReviewPaths: "docs/**" } }, "settings.fullReviewPaths"],
      [{ base: null, note: "", settings: { ...settings, fullReviewPaths: null } }, "settings.fullReviewPaths"],
      [{ base: null, note: "", settings: { ...settings, mergeMain: "sometimes" } }, "settings.mergeMain"],
      [{ base: null, note: "", settings: { ...settings, handoffAfterDev: true } }, "settings.handoffAfterDev"],
      [{ base: null, note: "", settings: { ...settings, devAfterScoping: null } }, "settings.devAfterScoping"],
      [{ base: null, note: "", settings: { ...settings, autoMerge: "always" } }, "settings.autoMerge"],
      [{ base: null, note: "", settings: { ...settings, maxRuns: 0 } }, "settings.maxRuns"],
      [{ base: null, note: "", settings: { ...settings, maxRuns: 1.5 } }, "settings.maxRuns"],
      [{ base: null, note: "", settings: { ...settings, releaseCheckWrites: true } }, "settings"],
      [{ base: null, note: "", settings: { ...settings, releaseTestPr: 12 } }, "settings"],
      [{ base: null, note: "", settings: { ...settings, mergeHoldPaths: "docs/**" } }, "settings.mergeHoldPaths"],
      [{ base: null, note: "", settings: { ...settings, outputProofThreshold: 1.01 } }, "settings.outputProofThreshold"],
      [{ base: null, note: "", settings: { ...settings, outputProofThreshold: -0.1 } }, "settings.outputProofThreshold"],
      [{ base: null, note: "", settings: { ...settings, outputProofThreshold: "0.8" } }, "settings.outputProofThreshold"],
      [{ base: null, note: "", settings: { ...settings, lightReviewThreshold: 1.5 } }, "settings.lightReviewThreshold"],
      [{ base: null, note: "", settings: { ...settings, lightReviewThreshold: null } }, "settings.lightReviewThreshold"],
      [{ base: null, note: "", settings: { ...settings, skimMaxLines: 12.5 } }, "settings.skimMaxLines"],
      [{ base: null, note: "", settings: { ...settings, skimMaxLines: -1 } }, "settings.skimMaxLines"],
      [{ base: null, note: "", settings: { ...settings, skimMaxLines: "50" } }, "settings.skimMaxLines"],
      [{ base: null, note: "", settings: { ...settings, skimMaxLines: null } }, "settings.skimMaxLines"],
      [{ base: null, note: "", settings: noModels }, "settings.runModels"],
      [{ base: null, note: "", settings: { ...settings, runModels: { dev: { model: null, effort: "huge" } } } }, "settings.runModels.dev.effort"],
      [{ base: null, note: "", settings: { ...settings, runModels: { dev: { model: "", effort: null } } } }, "settings.runModels.dev.model"],
      [{ base: null, note: "", settings: { ...settings, runModels: { dev: { model: "claude-opus-5-5" } } } }, "settings.runModels.dev.effort"],
      [{ base: null, note: "", settings: { ...settings, runModels: { nope: { model: null, effort: "low" } } } }, "settings.runModels"],
      // The supervisor does not read run_models, and the runner does not start a review run (WT-954).
      [{ base: null, note: "", settings: { ...settings, runModels: { ops: { model: "claude-haiku-5-5", effort: null } } } }, "settings.runModels"],
      [{ base: null, note: "", settings: { ...settings, runModels: { review: { model: "claude-haiku-5-5", effort: null } } } }, "settings.runModels"],
      // An entry with no model and no effort is the same as no entry (WT-954).
      [{ base: null, note: "", settings: { ...settings, runModels: { dev: { model: null, effort: null } } } }, "settings.runModels.dev"],
      [{ base: null, note: "", settings: { ...settings, runModels: { dev: { model: "  ", effort: "low" } } } }, "settings.runModels.dev.model"],
      [{ base: null, note: "", settings: { ...settings, runModels: null } }, "settings.runModels"],
      [{ base: null, settings }, "note"],
      [{ note: "", settings }, "base"],
      [{ base: 0, note: "", settings }, "base"],
      [{ base: null, note: "" }, "settings"],
    ];
    for (const glob of ["/docs/**", "./docs/**", "docs/", " docs/**", "docs/** ", "docs/{a,b}", "docs/[ab]", "!docs", "docs\\a", ""]) {
      cases.push([{ base: null, note: "", settings: { ...settings, mergeHoldPaths: ["docs/**", glob] } }, "settings.mergeHoldPaths.1"]);
      cases.push([{ base: null, note: "", settings: { ...settings, fullReviewPaths: ["docs/**", glob] } }, "settings.fullReviewPaths.1"]);
    }
    for (const [body, key] of cases) {
      const res = await call("POST", "/teams/NS/settings/versions", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(issues(res.body).some((i) => i.startsWith(`${key}: `)), `${key} in ${issues(res.body).join("; ")}`).toBe(true);
    }
    // An unknown key: the issue names it.
    for (const [body, path] of [
      [{ base: null, note: "", settings: { ...settings, mergeMian: "never" } }, "settings"],
      [{ base: null, note: "", settings, extra: 1 }, ""],
    ] as const) {
      const res = await call("POST", "/teams/NS/settings/versions", body);
      expect(res.status).toBe(400);
      const name = path === "" ? "extra" : "mergeMian";
      expect(issues(res.body).some((i) => i.startsWith(`${path}: `) && i.includes(name)), issues(res.body).join("; ")).toBe(true);
    }
    expect((await call("GET", "/teams/NS/settings")).status).toBe(404);
  });

  // The hold paths of a WT save with autoMerge "rules" keep each default hold path (ADR 0036, Hold paths). The check
  // runs after the glob shape check and before the 409 checks.
  const writer = (call: Awaited<ReturnType<typeof setup>>["call"]) => (team: string, base: number | null, s: TeamSettings) =>
    call("POST", `/teams/${team}/settings/versions`, { base, note: "", settings: s });
  const dropped = SEED.mergeHoldPaths.filter((p) => p !== "docs/adrs/**" && p !== "packages/runner/src/gate.ts");

  it("a WT write with autoMerge rules that drops a default hold path gets 400 that names each missing path", async () => {
    const { call } = await setup();
    const write = writer(call);
    // A list that drops two: 400 on mergeHoldPaths, and no version.
    const res = await write("WT", 1, { ...SEED, autoMerge: "rules", mergeHoldPaths: dropped });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: "validation failed",
      issues: [{ path: "settings.mergeHoldPaths", message: expect.stringContaining("docs/adrs/**, packages/runner/src/gate.ts") }],
    });
    // Before the 409 on base.
    expect((await write("WT", 7, { ...SEED, autoMerge: "rules", mergeHoldPaths: dropped })).status).toBe(400);
    // After the glob shape check: a bad glob gives the issue of the glob only.
    const bad = await write("WT", 1, { ...SEED, autoMerge: "rules", mergeHoldPaths: ["/docs/**"] });
    expect(bad.status).toBe(400);
    expect(issues(bad.body)).toEqual([expect.stringMatching(/^settings\.mergeHoldPaths\.0: /)]);
    expect((await call("GET", "/teams/WT/settings/versions")).body).toHaveLength(1);
  });

  it("a WT write with autoMerge rules that keeps each default hold path gets 201", async () => {
    const { call } = await setup();
    const write = writer(call);
    // A list that keeps each path through a wider glob.
    const wider = [...RULES_SEED.mergeHoldPaths.filter((p) => !p.startsWith("packages/runner/src/")), "packages/runner/src/**"];
    expect((await write("WT", 1, { ...SEED, autoMerge: "rules", mergeHoldPaths: wider })).status).toBe(201);
    // The default list.
    expect((await write("WT", 2, { ...RULES_SEED, autoMerge: "rules" })).status).toBe(201);
  });

  // The test PR file force-pushes and writes with the tokens of the runner, as the test tools do (ADR 0027). The bundle
  // import calls createBundleWriter, as the bundle seed does (ADR 0036, Hold paths). Version 1 is from before the two.
  it("the default hold paths hold the bundle import, and a WT write with autoMerge rules and the seed hold paths without it gets 400", async () => {
    const later = ["packages/api/src/bundle-import.ts"];
    for (const file of later) {
      expect(DEFAULT_TEAM_SETTINGS.mergeHoldPaths).toContain(file);
      expect(SEED.mergeHoldPaths).not.toContain(file);
      expect(existsSync(`${REPO_ROOT}${file}`), file).toBe(true);
    }
    const { call } = await setup();
    const res = await writer(call)("WT", 1, { ...SEED, autoMerge: "rules" });
    expect(res.status).toBe(400);
    expect(issues(res.body)).toEqual([expect.stringMatching(/^settings\.mergeHoldPaths: .* Add: packages\/api\/src\/bundle-import\.ts\.$/)]);
    expect((await call("GET", "/teams/WT/settings/versions")).body).toHaveLength(1);
  });

  // WT-1220: the test tools are gone, so no glob for them is a required hold path.
  it("a WT write with autoMerge rules needs no hold path for the removed test tools", async () => {
    const { call } = await setup();
    const required = ["packages/api/src/bundle-import.ts"];
    const mergeHoldPaths = [...SEED.mergeHoldPaths.filter((p) => !p.includes("test-tools") && !p.includes("test-pr") && !p.includes("pr-url")), ...required];
    expect((await writer(call)("WT", 1, { ...SEED, autoMerge: "rules", mergeHoldPaths })).status).toBe(201);
  });

  it("a WT write with autoMerge never does not check the hold paths", async () => {
    const { call } = await setup();
    expect((await writer(call)("WT", 1, { ...SEED, mergeHoldPaths: dropped })).status).toBe(201);
  });

  it("a write of another team does not check the hold paths", async () => {
    const { call } = await setup();
    const write = writer(call);
    // Rules, a list that drops nearly each default hold path, then an empty list.
    expect((await write("NS", null, { ...settings, autoMerge: "rules" })).status).toBe(201);
    expect((await write("NS", 1, { ...settings, mergeHoldPaths: [] })).status).toBe(201);
  });

  it("a WT write with autoMerge rules that drops a default hold path gets 400 before the 409 for equal settings", async () => {
    const { db, call } = await setup();
    const dropped: TeamSettings = { ...SEED, autoMerge: "rules", mergeHoldPaths: SEED.mergeHoldPaths.filter((p) => p !== "docs/adrs/**") };
    await db.execute(
      sql`INSERT INTO team_settings_versions (id, team, number, note, settings, created_at) VALUES (gen_random_uuid(), 'WT', 2, 'old', ${JSON.stringify(dropped)}::jsonb, now())`,
    );
    const res = await call("POST", "/teams/WT/settings/versions", { base: 2, note: "", settings: dropped });
    expect(res.status).toBe(400);
    expect(issues(res.body)).toEqual([expect.stringMatching(/^settings\.mergeHoldPaths: .*docs\/adrs\/\*\*/)]);
  });

  // ADR 0036, Read: a stored version from before a new key reads with the value of DEFAULT_TEAM_SETTINGS for it, and
  // the read drops a key that the schema does not name.
  it("a stored version with a missing key reads with the default, and an unknown key is dropped", async () => {
    const { db, call, client } = await setup();
    const { maxRuns: _, ...missing } = { ...settings, autoMerge: "rules" as const };
    const stored = JSON.stringify({ ...missing, extra: 1 });
    await db.execute(
      sql`INSERT INTO team_settings_versions (id, team, number, note, settings, created_at) VALUES (gen_random_uuid(), 'NS', 1, 'old', ${stored}::jsonb, now())`,
    );
    const read: TeamSettings = { ...settings, autoMerge: "rules", maxRuns: DEFAULT_TEAM_SETTINGS.maxRuns };
    const current = await call("GET", "/teams/NS/settings");
    expect(current.status).toBe(200);
    expect(current.body.settings).toEqual(read);
    expect((await call("GET", "/teams/NS/settings/versions")).body[0].settings).toEqual(read);
    expect((await call("GET", "/teams/NS/settings/versions/1")).body.settings).toEqual(read);
    expect((await client.teams.settings("NS")).settings).toEqual(read);
    // The settings with the default are equal to the stored version.
    const res = await call("POST", "/teams/NS/settings/versions", { base: 1, note: "", settings: read });
    expect(res.status).toBe(409);
  });

  it("a stored version with no fullReviewPaths key reads with the default list of its team, and a write and a read keep the given list", async () => {
    const { db, call } = await setup();
    const { fullReviewPaths: _f, ...old } = settings;
    await db.execute(
      sql`INSERT INTO team_settings_versions (id, team, number, note, settings, created_at) VALUES (gen_random_uuid(), 'NS', 1, 'old', ${JSON.stringify(old)}::jsonb, now())`,
    );
    expect((await call("GET", "/teams/NS/settings")).body.settings.fullReviewPaths).toEqual([]);
    for (const [base, fullReviewPaths] of [
      [1, ["packages/runner/src/*.ts"]],
      [2, []],
    ] as const) {
      const res = await call("POST", "/teams/NS/settings/versions", { base, note: "", settings: { ...settings, fullReviewPaths } });
      expect(res.status).toBe(201);
      expect(res.body.settings.fullReviewPaths).toEqual(fullReviewPaths);
      expect((await call("GET", "/teams/NS/settings")).body.settings.fullReviewPaths).toEqual(fullReviewPaths);
    }
  });

  // ADR 0036, Read: a missing key gets the default of the team of the version (WT-1070).
  it("a stored version with no hold paths and no full review paths reads with the defaults of its team, and a stored value stays", async () => {
    const { db, call, client } = await setup();
    const { mergeHoldPaths: _h, fullReviewPaths: _f, ...old } = settings;
    const insert = (team: string, number: number, stored: unknown) =>
      db.execute(
        sql`INSERT INTO team_settings_versions (id, team, number, note, settings, created_at) VALUES (gen_random_uuid(), ${team}, ${number}, 'old', ${JSON.stringify(stored)}::jsonb, now())`,
      );
    await insert("NS", 1, DEFAULT_TEAM_SETTINGS);
    await insert("NS", 2, old);
    await insert("WT", 2, old);
    // NS v1 holds the WT lists: they stay.
    expect((await call("GET", "/teams/NS/settings/versions/1")).body.settings).toEqual(DEFAULT_TEAM_SETTINGS);
    // NS v2 has no value: the NS defaults.
    expect((await call("GET", "/teams/NS/settings")).body.settings).toEqual(defaultTeamSettings("NS"));
    expect((await call("GET", "/teams/NS/settings/versions")).body.map((v: SettingsVersion) => v.settings)).toEqual([defaultTeamSettings("NS"), DEFAULT_TEAM_SETTINGS]);
    expect((await client.teams.settings("NS")).settings).toEqual(defaultTeamSettings("NS"));
    // WT v2 has no value: the WT defaults, as WT v1 keeps the WT fullReviewPaths.
    expect((await call("GET", "/teams/WT/settings/versions/2")).body.settings).toEqual(defaultTeamSettings("WT"));
    expect((await call("GET", "/teams/WT/settings/versions/1")).body.settings.fullReviewPaths).toEqual(DEFAULT_TEAM_SETTINGS.fullReviewPaths);
  });

  it("a stored version with no runModels key reads with {}, and a write and a read keep the given models", async () => {
    const { db, call } = await setup();
    const { runModels: _r, ...old } = settings;
    await db.execute(
      sql`INSERT INTO team_settings_versions (id, team, number, note, settings, created_at) VALUES (gen_random_uuid(), 'NS', 1, 'old', ${JSON.stringify(old)}::jsonb, now())`,
    );
    expect((await call("GET", "/teams/NS/settings")).body.settings.runModels).toEqual({});
    for (const [base, runModels] of [
      [1, { dev: { model: "claude-opus-5-5", effort: "high" }, chat: { model: null, effort: "low" } }],
      [2, { scoping: { model: "claude-sonnet-5-5", effort: null } }],
      [3, {}],
    ] as const) {
      const res = await call("POST", "/teams/NS/settings/versions", { base, note: "", settings: { ...settings, runModels } });
      expect(res.status).toBe(201);
      expect(res.body.settings.runModels).toEqual(runModels);
      expect((await call("GET", "/teams/NS/settings")).body.settings.runModels).toEqual(runModels);
    }
  });

  // linear_project of a version from before the key reads null, the whole Linear team.
  it("a stored version with no linearProject key reads with null, and a write and a read keep the given project", async () => {
    const { db, call } = await setup();
    const { linearProject: _p, ...old } = settings;
    await db.execute(
      sql`INSERT INTO team_settings_versions (id, team, number, note, settings, created_at) VALUES (gen_random_uuid(), 'NS', 1, 'old', ${JSON.stringify(old)}::jsonb, now())`,
    );
    expect((await call("GET", "/teams/NS/settings")).body.settings.linearProject).toBeNull();
    for (const [base, linearProject] of [
      [1, "nest-scout-5f0c1a2b3c4d"],
      [2, null],
    ] as const) {
      const res = await call("POST", "/teams/NS/settings/versions", { base, note: "", settings: { ...settings, linearProject } });
      expect(res.status).toBe(201);
      expect((await call("GET", "/teams/NS/settings")).body.settings.linearProject).toBe(linearProject);
    }
    const blank = await call("POST", "/teams/NS/settings/versions", { base: 3, note: "", settings: { ...settings, linearProject: " " } });
    expect(blank.status).toBe(400);
  });

  // linear_team of a version from before the key reads null, the Linear team whose key is the team key (WT-1076).
  it("a stored version with no linearTeam key reads with null, and a write and a read keep the given Linear team", async () => {
    const { db, call } = await setup();
    const { linearTeam: _t, ...old } = settings;
    await db.execute(
      sql`INSERT INTO team_settings_versions (id, team, number, note, settings, created_at) VALUES (gen_random_uuid(), 'NS', 1, 'old', ${JSON.stringify(old)}::jsonb, now())`,
    );
    expect((await call("GET", "/teams/NS/settings")).body.settings.linearTeam).toBeNull();
    for (const [base, linearTeam] of [
      [1, "DEV"],
      [2, null],
    ] as const) {
      const res = await call("POST", "/teams/NS/settings/versions", { base, note: "", settings: { ...settings, linearTeam } });
      expect(res.status).toBe(201);
      expect((await call("GET", "/teams/NS/settings")).body.settings.linearTeam).toBe(linearTeam);
    }
    const bad = await call("POST", "/teams/NS/settings/versions", { base: 3, note: "", settings: { ...settings, linearTeam: "dev" } });
    expect(bad.status).toBe(400);
  });

  // ADR 0036, Read: the read drops what the schema does not name, so a stored entry of a kind that the runner does not
  // read, or an entry that a write refuses, does not fail the read (WT-954). A write trims the model.
  it("a read drops a stored entry of ops, of an unknown kind or with two nulls, and a write trims the model", async () => {
    const { db, call } = await setup();
    const runModels = { ops: { model: "x", effort: null }, gone: { model: "x", effort: null }, chat: { model: null, effort: null }, dev: { model: "y", effort: null } };
    await db.execute(
      sql`INSERT INTO team_settings_versions (id, team, number, note, settings, created_at) VALUES (gen_random_uuid(), 'NS', 1, 'old', ${JSON.stringify({ ...settings, runModels })}::jsonb, now())`,
    );
    const read = await call("GET", "/teams/NS/settings");
    expect(read.status).toBe(200);
    expect(read.body.settings.runModels).toEqual({ dev: { model: "y", effort: null } });
    expect((await call("GET", "/teams/NS/settings/versions/1")).body.settings.runModels).toEqual({ dev: { model: "y", effort: null } });
    expect((await call("GET", "/teams/NS/settings/versions")).body[0].settings.runModels).toEqual({ dev: { model: "y", effort: null } });
    const res = await call("POST", "/teams/NS/settings/versions", { base: 1, note: "", settings: { ...settings, runModels: { dev: { model: " z ", effort: null } } } });
    expect(res.status).toBe(201);
    expect(res.body.settings.runModels).toEqual({ dev: { model: "z", effort: null } });
    expect((await call("GET", "/teams/NS/settings")).body.settings.runModels).toEqual({ dev: { model: "z", effort: null } });
  });

  it("a write with the runModels of the current version in another key order gives 409", async () => {
    const { call } = await setup();
    const runModels = { dev: { model: "claude-opus-5-5", effort: "high" }, chat: { model: null, effort: "low" } };
    expect((await call("POST", "/teams/NS/settings/versions", { base: null, note: "", settings: { ...settings, runModels } })).status).toBe(201);
    const reordered = { chat: { effort: "low", model: null }, dev: { effort: "high", model: "claude-opus-5-5" } };
    const res = await call("POST", "/teams/NS/settings/versions", { base: 1, note: "", settings: { ...settings, runModels: reordered } });
    expect(res.status).toBe(409);
  });

  it("a write or a read for a bad team gives 400", async () => {
    const { call } = await setup();
    expect((await call("POST", "/teams/wt/settings/versions", { base: null, note: "", settings })).status).toBe(400);
    expect((await call("GET", "/teams/wt/settings")).status).toBe(400);
    expect((await call("GET", "/teams/wt/settings/versions")).status).toBe(400);
  });

  it("GET /teams/:team/settings for a team with no version gives 404", async () => {
    const { call } = await setup();
    const res = await call("GET", "/teams/NS/settings");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe(NO_SETTINGS_VERSION_ERROR);
    expect((await call("GET", "/teams/NS/settings/versions")).body).toEqual([]);
  });

  it("a read of a version that does not exist gives 404", async () => {
    const { call } = await setup();
    await twoVersions(call);
    for (const path of ["/teams/NS/settings/versions/3", "/teams/NS/settings/versions/0", "/teams/NS/settings/versions/x", "/teams/NS/settings/versions/01", "/teams/NS/settings/versions/2147483648", "/teams/AB/settings/versions/1"]) {
      const res = await call("GET", path);
      expect(res.status, path).toBe(404);
      expect(res.body.error).toBe("settings version not found");
    }
  });

  it("the settings writer of the contract writes a version, and the client reads it", async () => {
    const { app, client } = await setup();
    const writer = createSettingsWriter({
      baseUrl: "http://watchtower.test",
      token: TOKEN,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
        Promise.resolve(app.request(input instanceof Request ? input : String(input), init))) as typeof fetch,
    });
    const version = await writer.write("WT", { base: 1, note: "auto merge", settings: { ...RULES_SEED, autoMerge: "rules" } });
    expect(version).toMatchObject({ team: "WT", number: 2, note: "auto merge" });
    expect(await client.teams.settings("WT")).toEqual(version);
    expect((await client.teams.settingsVersions("WT")).map((v) => v.number)).toEqual([2, 1]);
    expect((await client.teams.settingsVersion("WT", 1)).settings).toEqual(SEED);
  });
});
