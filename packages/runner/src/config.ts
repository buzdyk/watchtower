import {
  ApiRequestError,
  type ChangeTopic,
  defaultTeamSettings,
  MODEL_KINDS,
  ModelKind,
  NO_SETTINGS_VERSION_ERROR,
  type RunKind,
  type RunModel,
  type RunModels,
  type SettingsVersion,
  type Team,
  type TeamSettings,
} from "@watchtower/contract";

// The runner settings of the team come from the store (ADR 0036): GET /teams/:team/settings at the start, and again
// on each change of the topic SETTINGS_TOPIC and on each ready of the change stream. A person writes them on the
// settings page of the web app. A change needs no commit and no restart: the next decision reads the new value.

// The topic of the change stream for a new settings version, of any team. The event does not name the team, so the
// runner reads the settings of its own team again.
export const SETTINGS_TOPIC: ChangeTopic = "team_settings_versions";

// The names of the settings in the log, as the settings page names them.
const NAMES: Record<keyof TeamSettings, string> = {
  mergeMain: "merge_main",
  handoffAfterDev: "handoff_after_dev",
  devAfterScoping: "dev_after_scoping",
  autoMerge: "auto_merge",
  mergeHoldPaths: "merge_hold_paths",
  fullReviewPaths: "full_review_paths",
  testPaths: "test_paths",
  outputProofThreshold: "output_proof_threshold",
  lightReviewThreshold: "light_review_threshold",
  skimMaxLines: "skim_max_lines",
  maxHandoffRounds: "max_handoff_rounds",
  runModels: "run_models",
  releaseCheckWrites: "release_check_writes",
  maxOpenPrs: "max_open_prs",
  linearProject: "linear_project",
  linearTeam: "linear_team",
  maxRuns: "max_runs",
};
const KEYS = Object.keys(NAMES) as (keyof TeamSettings)[];

// The settings that the runner uses. current gives the values for the next decision, and versionId the id of their
// settings version, null for the defaults of a team with no settings version. refresh reads the settings again and
// never throws: a failed read keeps the last values and logs the error. onChange calls the listener after a refresh
// that changed a value.
export type RunnerSettings = {
  current: () => TeamSettings;
  versionId: () => string | null;
  refresh: () => Promise<void>;
  onChange: (listener: (next: TeamSettings, prev: TeamSettings) => void) => void;
};

// Settings that do not change: the defaults of the team with the given values over them. A key with undefined keeps the
// default. For a runner with no api read, and for the tests.
export function fixedSettings(team: Team, over: { [K in keyof TeamSettings]?: TeamSettings[K] | undefined } = {}): RunnerSettings {
  const given = Object.fromEntries(Object.entries(over).filter(([, value]) => value !== undefined));
  const settings: TeamSettings = { ...defaultTeamSettings(team), ...given };
  return { current: () => settings, versionId: () => null, refresh: async () => {}, onChange: () => {} };
}

// The --max-runs flag of serve as a number, or undefined with no flag. Throws on a flag that is not a whole number
// of 1 or more.
export function maxRunsFlag(flag: string | undefined): number | undefined {
  if (flag === undefined) return undefined;
  const maxRuns = /^\d+$/.test(flag) ? Number(flag) : NaN;
  if (!Number.isSafeInteger(maxRuns) || maxRuns < 1) throw new Error("--max-runs must be a whole number of 1 or more.");
  return maxRuns;
}

// The settings of the team of the runner, from the api. read: GET /teams/:team/settings of the team. A team with no
// settings version gets defaultTeamSettings(team). maxRuns: the --max-runs flag of serve, over max_runs of the store.
export function createTeamSettings({
  team,
  read,
  maxRuns,
  log,
}: {
  team: Team;
  read: () => Promise<SettingsVersion>;
  maxRuns?: number;
  log: (message: string) => void;
}): RunnerSettings & { start: () => Promise<string[]> } {
  const defaults = defaultTeamSettings(team);
  let settings: TeamSettings = withFlag(defaults);
  // The number and the id of the version of settings, or null for the defaults of the team.
  let version: number | null = null;
  let versionId: string | null = null;
  const listeners: ((next: TeamSettings, prev: TeamSettings) => void)[] = [];
  // The read in progress, and whether a change came during it: the read that ends last is the newest.
  let reading: Promise<void> | null = null;
  let again = false;

  function withFlag(stored: TeamSettings): TeamSettings {
    return maxRuns === undefined ? stored : { ...stored, maxRuns };
  }

  // The current version, or null when the team has no settings version: the 404 of the settings route. Throws on
  // another error, also on a 404 with another body, for example from an api with no settings route.
  async function fetchVersion(): Promise<SettingsVersion | null> {
    try {
      return await read();
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 404 && err.body?.error === NO_SETTINGS_VERSION_ERROR) return null;
      throw err;
    }
  }

  function source(key: keyof TeamSettings): string {
    if (key === "maxRuns" && maxRuns !== undefined) return "flag --max-runs";
    return version === null ? "default: no settings version" : `store v${version}`;
  }

  function line(key: keyof TeamSettings): string {
    return `${NAMES[key]}: ${show(key, settings)} (${source(key)})`;
  }

  // One read. On another version, it logs the version line, then a line for each changed value. It calls the
  // listeners when a value changed.
  async function readOnce(): Promise<void> {
    let next: SettingsVersion | null;
    try {
      next = await fetchVersion();
      // The api does not delete a version: after a version, the 404 of no settings version is a failed read.
      if (next === null && version !== null) throw new Error("the api gives no settings version");
    } catch (err) {
      log(`settings: the read failed, so the runner keeps the values of ${version === null ? "the defaults" : `store v${version}`}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const prev = settings;
    const prevVersion = version;
    version = next?.number ?? null;
    versionId = next?.id ?? null;
    settings = withFlag(next?.settings ?? defaults);
    const changed = KEYS.filter((key) => show(key, prev) !== show(key, settings));
    // One version line for each other version, also with no changed value: the log shows that the runner read it.
    if (version !== null && version !== prevVersion) {
      log(`settings: store v${version}${changed.length === 0 ? " (no value changed)" : `, ${changed.length} ${changed.length === 1 ? "value" : "values"} changed`}`);
    }
    for (const key of changed) log(`settings: ${line(key)}`);
    if (changed.length > 0) for (const listener of listeners) listener(settings, prev);
  }

  return {
    // The read at the start of serve. Returns the lines of the start log: each setting, its value and its source.
    // Throws when the read fails with an error other than the 404 of no settings version: the runner does not start.
    async start() {
      const first = await fetchVersion();
      version = first?.number ?? null;
      versionId = first?.id ?? null;
      settings = withFlag(first?.settings ?? defaults);
      return KEYS.map(line);
    },
    current: () => settings,
    versionId: () => versionId,
    refresh() {
      if (reading) {
        again = true;
        return reading;
      }
      // reading is cleared in the same tick as the end of the loop: a refresh after that starts a new read.
      reading = (async () => {
        try {
          do {
            again = false;
            await readOnce();
          } while (again);
        } finally {
          reading = null;
        }
      })();
      return reading;
    },
    onChange(listener) {
      listeners.push(listener);
    },
  };
}

// The value of the setting as the log gives it.
function show(key: keyof TeamSettings, settings: TeamSettings): string {
  const value = settings[key];
  if (key === "mergeHoldPaths" || key === "fullReviewPaths" || key === "testPaths") return (value as string[]).length > 0 ? (value as string[]).join(", ") : "none";
  if (key === "maxOpenPrs") return value === null ? "no limit" : String(value);
  if (key === "linearProject") return value === null ? "whole team" : String(value);
  if (key === "linearTeam") return value === null ? "team key" : String(value);
  if (key === "runModels") {
    // In the order of MODEL_KINDS, not in the order of the store.
    const entries = MODEL_KINDS.flatMap((kind) => (settings.runModels[kind] ? [[kind, settings.runModels[kind]] as const] : []));
    return entries.length > 0 ? entries.map(([kind, m]) => `${kind} ${m.model ?? "default"}/${m.effort ?? "default"}`).join(", ") : "none";
  }
  return String(value);
}

// The options of query() for the model and the effort of a run kind (run_models, ADR 0036). A kind with no entry, a
// kind that is not a model kind (ops, review, a run with no kind), or a null field passes no option: the SDK default.
export function modelOptions(runModels: RunModels, kind: RunKind | null): { model?: string; effort?: NonNullable<RunModel["effort"]> } {
  const model = ModelKind.safeParse(kind);
  const entry = model.success ? runModels[model.data] : undefined;
  return {
    ...(entry?.model ? { model: entry.model } : {}),
    ...(entry?.effort ? { effort: entry.effort } : {}),
  };
}
