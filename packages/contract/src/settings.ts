import { z } from "zod";
import { globRegex } from "./merge.ts";
import { Effort, Id, INT4_MAX, RunKind, Team, Timestamp } from "./schemas.ts";

// The runner settings of each team (ADR 0036). Each write makes a new version, and a version does not change.

// When the runner queues a merge run on an open PR that is behind its base (ADR 0013). never: no merge run.
// conflicts: only when a merge of the base has conflicts. always: on each new commit of the base.
export const MergeMain = z.enum(["never", "conflicts", "always"]);
// Whether the runner queues a handoff run when a dev run ends done with a PR.
export const HandoffAfterDev = z.enum(["auto", "manual"]);
// Whether the runner queues the dev runs when the publish of a scoping run ends it done (ADR 0020).
export const DevAfterScoping = z.enum(["auto", "manual"]);
// Whether the runner merges a PR that passes the merge rule (ADR 0021).
export const AutoMerge = z.enum(["never", "rules"]);

// The branch of the test PR of the release checks in the target repo (ADR 0027). The runner owns it: it pushes the
// branch and opens the PR when the branch has no open PR. The merge check never merges a PR of this branch.
export const RELEASE_TEST_BRANCH = "watchtower/release-checks";

// The run kinds whose turns read run_models. Not ops: the supervisor runs it, and it does not read run_models. Not
// review: the runner does not start a review run.
export const ModelKind = RunKind.extract(["scoping", "dev", "handoff", "merge", "answer", "chat", "check"]);
export const MODEL_KINDS = ModelKind.options;
// The model and the effort of the runs of one kind. Null: the runner does not pass that option, so the run gets the
// default of the SDK. The model is the model option of query(): the SDK checks the name, and a turn with a model that
// it rejects fails with the error of the SDK. An entry with two nulls is the same as no entry, so a write refuses it.
export const RunModel = z
  .strictObject({
    model: z.string().trim().min(1).nullable(),
    effort: Effort.nullable(),
  })
  .refine((entry) => entry.model !== null || entry.effort !== null, { message: "give a model or an effort, or no entry for the kind" });
// The model and the effort of each model kind. A kind with no entry gets the defaults of the SDK.
export const RunModels = z.partialRecord(ModelKind, RunModel);

// The run models of a stored version (ADR 0036, Read): the read keeps the entry of each model kind that parses as
// RunModel, and drops the other entries. A write uses the strict RunModels.
const StoredRunModels = z.record(z.string(), z.unknown()).transform(
  (stored): RunModels =>
    Object.fromEntries(
      Object.entries(stored).flatMap(([kind, entry]) => {
        const k = ModelKind.safeParse(kind);
        const e = RunModel.safeParse(entry);
        return k.success && e.success ? [[k.data, e.data]] : [];
      }),
    ),
);

// The message of a glob that the merge check does not support.
export const HOLD_GLOB_MESSAGE = "a glob with **, * and ? only, in a path from the repo root";

// True for a glob that the merge check supports: globRegex knows only **, * and ?, over a path from the repo root.
// So no leading "/" or "./", no trailing "/", no space at an end, and none of {}[]!\.
export const isHoldGlob = (glob: string) => glob.length > 0 && !/^\.?\/|\/$|^\s|\s$|[{}[\]!\\]/.test(glob);

// A glob of the paths that hold a PR from a merge by the runner.
export const HoldGlob = z.string().refine(isHoldGlob, { message: HOLD_GLOB_MESSAGE });

// Each key is required. A key that the schema does not name fails the parse.
export const TeamSettings = z.strictObject({
  mergeMain: MergeMain,
  handoffAfterDev: HandoffAfterDev,
  devAfterScoping: DevAfterScoping,
  autoMerge: AutoMerge,
  // The globs of the paths that hold a PR from a merge by the runner: a person merges it.
  mergeHoldPaths: z.array(HoldGlob),
  // The globs of the paths that give a handoff run the full review (ADR 0031, rule 4): the files that change what a
  // run can do. Each pick reads them. Empty: rule 4 never applies.
  fullReviewPaths: z.array(HoldGlob),
  // The globs of the test files: the size rule counts only the lines of the other files, and the Jev state of
  // the handoff call gives the lines of the test files apart. A path that no glob matches counts as code. Each pick
  // reads them.
  testPaths: z.array(HoldGlob),
  // The most agent turns of the runner at a time, besides the forced slot and the chat turns. The --max-runs flag of
  // serve goes over it.
  maxRuns: z.number().int().min(1).max(INT4_MAX),
  // The most open PRs of the team (WT-924): the PRs that are not merged and not closed, and the dev runs that run and
  // have no PR yet. At the limit, the runner claims no dev run that is not forced: the open PRs get the slots for their
  // handoffs and merges. Null: no limit.
  maxOpenPrs: z.number().int().min(1).max(INT4_MAX).nullable(),
  // True: a check run gets the test tools, which write only to the test PR of the release checks, the open PR of
  // RELEASE_TEST_BRANCH, and its watch (ADR 0027). False: a check run only reads.
  releaseCheckWrites: z.boolean(),
  // The thresholds of the pick of the shape of a handoff run (ADR 0031, rule 3). At or above it, the pOutput of Jev
  // gives output proof, and the pLight of Jev gives light review, unless the size rule gives skim review: with output
  // proof, a branch of at most skimMaxLines changed lines in its code files gets skim. Each pick reads them.
  outputProofThreshold: z.number().min(0).max(1),
  lightReviewThreshold: z.number().min(0).max(1),
  // The limit of the size rule (ADR 0031): the most added and removed lines of the code files of a branch that gets
  // skim review. The lines of the test files do not count. Each pick reads it.
  skimMaxLines: z.number().int().min(0).max(INT4_MAX),
  // The most review rounds of a handoff run after its first review (ADR 0031): a round fixes the open blockers and
  // re-grills the fixes. After the last round, each blocker that is still open goes to the user as a question. Each
  // pick of a shape reads it.
  maxHandoffRounds: z.number().int().min(0).max(INT4_MAX),
  // The model and the effort that the runner passes to query() for each turn of a run of the kind, and for its search
  // session. Each turn reads them.
  runModels: RunModels,
  // The Linear project of the team (WT-1066): its ID (a UUID), the project URL, or its slug ID. The sync, and so the
  // claims, keep only the issues of the team in the project, and each new issue of the team goes in it. Each sync
  // resolves it. Null: the whole Linear team.
  linearProject: z.string().trim().min(1).nullable(),
  // The key of the Linear team of the team (WT-1076). Two teams can have the same Linear team, each with its own
  // linearProject. Null: the Linear team whose key is the team key.
  linearTeam: Team.nullable(),
});

// The settings of WT with no settings version. The hold paths are the default hold paths of ADR 0036, and the full
// review paths the default full review paths of ADR 0031: paths of the watchtower repo. defaultTeamSettings gives the
// defaults of another team.
export const DEFAULT_TEAM_SETTINGS: TeamSettings = {
  mergeMain: "conflicts",
  handoffAfterDev: "auto",
  devAfterScoping: "manual",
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
    "packages/runner/src/test-pr.ts",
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
    "packages/api/src/bundle-import.ts",
    "packages/runner/src/bundle.ts",
    "packages/runner/test/bundles.test.ts",
    "packages/runner/test/settings.test.ts",
  ],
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
    "packages/runner/src/test-tools.ts",
    "packages/runner/src/test-pr.ts",
    "packages/runner/src/pr-url.ts",
  ],
  testPaths: ["**/test/**", "**/tests/**", "**/__tests__/**", "**/spec/**", "**/*.test.*", "**/*.spec.*", "**/*_test.*", "**/test_*.*"],
  maxRuns: 5,
  maxOpenPrs: 4,
  releaseCheckWrites: false,
  outputProofThreshold: 0.8,
  lightReviewThreshold: 0.8,
  skimMaxLines: 50,
  maxHandoffRounds: 2,
  runModels: {},
  linearProject: null,
  linearTeam: null,
};

// The hold paths of a team other than WT with no settings version: a change to CI or to the devcontainer needs a person
// in each repo.
export const OTHER_TEAM_HOLD_PATHS: readonly string[] = Object.freeze([".github/**", ".devcontainer/**"]);

// The settings of a team with no settings version (ADR 0036, Team). WT gets DEFAULT_TEAM_SETTINGS. Another team gets
// OTHER_TEAM_HOLD_PATHS as hold paths and no full review path: the full review paths are specific to a repo, so the
// user picks them. The other keys are the same for each team.
export function defaultTeamSettings(team: Team): TeamSettings {
  const d = DEFAULT_TEAM_SETTINGS;
  const wt = team === "WT";
  return {
    ...d,
    mergeHoldPaths: wt ? [...d.mergeHoldPaths] : [...OTHER_TEAM_HOLD_PATHS],
    fullReviewPaths: wt ? [...d.fullReviewPaths] : [],
    testPaths: [...d.testPaths],
    runModels: { ...d.runModels },
  };
}

// The hold paths that a WT save with autoMerge "rules" must keep: the default merge_hold_paths (ADR 0036).
export const REQUIRED_HOLD_PATHS: readonly string[] = Object.freeze([...DEFAULT_TEAM_SETTINGS.mergeHoldPaths]);

// Sample paths under a required glob. A glob keeps the entry only when it matches each of them.
const LONG_NAME = "sample-0001.md";
const samplePaths = (glob: string): string[] =>
  [
    ["x/x", "x"],
    [LONG_NAME, LONG_NAME],
    [`a/b/${LONG_NAME}`, LONG_NAME],
  ].map(([any, one]) => glob.replace(/\*\*|\*|\?/g, (m) => (m === "**" ? any! : m === "*" ? one! : "x")));

// The required hold paths that no glob of the list matches, in the order of REQUIRED_HOLD_PATHS. A glob keeps an entry
// when it matches the entry as a path, and each sample path under it: so the same glob or a wider glob keeps it, and
// "docs/adrs/*" or "docs/adrs/?**/?" does not keep "docs/adrs/**".
export function missingHoldPaths(globs: readonly string[]): string[] {
  const regexes = globs.map(globRegex);
  return REQUIRED_HOLD_PATHS.filter(
    (entry) => !regexes.some((re) => re.test(entry) && samplePaths(entry).every((path) => re.test(path))),
  );
}

// The error of the 404 of GET /teams/:team/settings for a team with no settings version. It tells this 404 from another
// 404.
export const NO_SETTINGS_VERSION_ERROR = "settings of the team not found";

// The settings of a stored version (ADR 0036, Read). A version does not change, so a version from before a new key
// has no value for it: the read gives the value of DEFAULT_TEAM_SETTINGS. storedTeamSettings and SettingsVersion first
// fill in the TEAM_DEFAULT_KEYS with the defaults of the team of the version. The read drops a key that the schema does
// not name. A write uses the strict TeamSettings. StoredTeamSettings is a preprocess with no shape: read one key
// through the shape of this object.
export const StoredTeamSettingsObject = z.object({
  mergeMain: MergeMain.default(DEFAULT_TEAM_SETTINGS.mergeMain),
  handoffAfterDev: HandoffAfterDev.default(DEFAULT_TEAM_SETTINGS.handoffAfterDev),
  devAfterScoping: DevAfterScoping.default(DEFAULT_TEAM_SETTINGS.devAfterScoping),
  autoMerge: AutoMerge.default(DEFAULT_TEAM_SETTINGS.autoMerge),
  mergeHoldPaths: TeamSettings.shape.mergeHoldPaths.default(() => [...DEFAULT_TEAM_SETTINGS.mergeHoldPaths]),
  fullReviewPaths: TeamSettings.shape.fullReviewPaths.default(() => [...DEFAULT_TEAM_SETTINGS.fullReviewPaths]),
  testPaths: TeamSettings.shape.testPaths.default(() => [...DEFAULT_TEAM_SETTINGS.testPaths]),
  maxRuns: TeamSettings.shape.maxRuns.default(DEFAULT_TEAM_SETTINGS.maxRuns),
  maxOpenPrs: TeamSettings.shape.maxOpenPrs.default(DEFAULT_TEAM_SETTINGS.maxOpenPrs),
  releaseCheckWrites: TeamSettings.shape.releaseCheckWrites.default(DEFAULT_TEAM_SETTINGS.releaseCheckWrites),
  outputProofThreshold: TeamSettings.shape.outputProofThreshold.default(DEFAULT_TEAM_SETTINGS.outputProofThreshold),
  lightReviewThreshold: TeamSettings.shape.lightReviewThreshold.default(DEFAULT_TEAM_SETTINGS.lightReviewThreshold),
  skimMaxLines: TeamSettings.shape.skimMaxLines.default(DEFAULT_TEAM_SETTINGS.skimMaxLines),
  maxHandoffRounds: TeamSettings.shape.maxHandoffRounds.default(DEFAULT_TEAM_SETTINGS.maxHandoffRounds),
  runModels: StoredRunModels.default(() => ({ ...DEFAULT_TEAM_SETTINGS.runModels })),
  linearProject: TeamSettings.shape.linearProject.default(DEFAULT_TEAM_SETTINGS.linearProject),
  linearTeam: TeamSettings.shape.linearTeam.default(DEFAULT_TEAM_SETTINGS.linearTeam),
});

// A version from before releaseCheckWrites (WT-926) has releaseTestPr in its place: a number turned the test tools on.
// Such a version reads releaseCheckWrites as true when releaseTestPr is a number, else false. A version with
// releaseCheckWrites keeps its value. The read then drops releaseTestPr, as each key that the schema does not name.
export const StoredTeamSettings = z.preprocess((stored) => {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored) || "releaseCheckWrites" in stored) return stored;
  return { ...stored, releaseCheckWrites: typeof (stored as { releaseTestPr?: unknown }).releaseTestPr === "number" };
}, StoredTeamSettingsObject);

// The keys whose default depends on the team (defaultTeamSettings).
const TEAM_DEFAULT_KEYS = ["mergeHoldPaths", "fullReviewPaths"] as const;

// The stored settings with the defaults of the team for each team default key with no value. A key with a value keeps
// it. A value that is not an object stays as it is, so the parse fails on it.
function withTeamDefaults(team: unknown, stored: unknown): unknown {
  const t = Team.safeParse(team);
  if (!t.success || typeof stored !== "object" || stored === null || Array.isArray(stored)) return stored;
  const defaults = defaultTeamSettings(t.data);
  const missing = TEAM_DEFAULT_KEYS.filter((key) => (stored as Record<string, unknown>)[key] === undefined);
  return { ...stored, ...Object.fromEntries(missing.map((key) => [key, defaults[key]])) };
}

// The settings of a stored version of the team (ADR 0036, Read): a missing key gets the value of
// defaultTeamSettings(team). So WT v1, which has no fullReviewPaths, reads the WT list, and a version with a value keeps
// it.
export function storedTeamSettings(team: Team, stored: unknown): TeamSettings {
  return StoredTeamSettings.parse(withTeamDefaults(team, stored));
}

// number: 1 for the first version of the settings of the team, then 2, 3... The read of settings fills in the defaults
// of the team of the version (storedTeamSettings).
export const SettingsVersion = z.preprocess(
  (stored) =>
    typeof stored === "object" && stored !== null && !Array.isArray(stored) && "settings" in stored
      ? { ...stored, settings: withTeamDefaults((stored as { team?: unknown }).team, (stored as { settings: unknown }).settings) }
      : stored,
  z.object({
    id: Id,
    team: Team,
    number: z.number().int().min(1),
    note: z.string(),
    createdAt: Timestamp,
    settings: StoredTeamSettings,
  }),
);

// base: the number of the current version, null for the first version. A write with another base gets 409, so a
// write does not overwrite a version that the writer did not read.
export const WriteSettingsVersion = z.strictObject({
  base: z.number().int().min(1).nullable(),
  note: z.string(),
  settings: TeamSettings,
});

export type MergeMain = z.infer<typeof MergeMain>;
export type HandoffAfterDev = z.infer<typeof HandoffAfterDev>;
export type DevAfterScoping = z.infer<typeof DevAfterScoping>;
export type AutoMerge = z.infer<typeof AutoMerge>;
export type ModelKind = z.infer<typeof ModelKind>;
export type RunModel = z.infer<typeof RunModel>;
export type RunModels = z.infer<typeof RunModels>;
export type TeamSettings = z.infer<typeof TeamSettings>;
export type SettingsVersion = z.infer<typeof SettingsVersion>;
export type WriteSettingsVersion = z.input<typeof WriteSettingsVersion>;
