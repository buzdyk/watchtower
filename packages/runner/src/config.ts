import { ApiRequestError, type ChangeTopic, DEFAULT_TEAM_SETTINGS, type SettingsVersion, type TeamSettings } from "@watchtower/contract";

// The runner settings of the team come from the store (ADR 0036): GET /teams/:team/settings at the start, and again
// on each change of the topic SETTINGS_TOPIC and on each ready of the change stream. A person writes them on the
// settings page of the web app. A change needs no commit and no restart: the next decision reads the new value.

// The topic of the change stream for a new settings version, of any team. The event does not name the team, so the
// runner reads the settings of its own team again.
export const SETTINGS_TOPIC: ChangeTopic = "team_settings_versions";

// The globs of the paths that hold a PR from a merge by the runner, with no settings version. They are paths of the
// watchtower repo: a runner with another target repo sets merge_hold_paths on the settings page.
export const DEFAULT_MERGE_HOLD_PATHS: readonly string[] = DEFAULT_TEAM_SETTINGS.mergeHoldPaths;

// The error of the 404 of GET /teams/:team/settings for a team with no settings version (packages/api/src/routes/settings.ts).
const NO_VERSION_ERROR = "settings of the team not found";

// The names of the settings in the log, as the settings page names them.
const NAMES: Record<keyof TeamSettings, string> = {
  mergeMain: "merge_main",
  handoffAfterDev: "handoff_after_dev",
  devAfterScoping: "dev_after_scoping",
  autoMerge: "auto_merge",
  mergeHoldPaths: "merge_hold_paths",
  releaseTestPr: "release_test_pr",
  maxRuns: "max_runs",
};
const KEYS = Object.keys(NAMES) as (keyof TeamSettings)[];

// The settings that the runner uses. current gives the values for the next decision. refresh reads the settings
// again and never throws: a failed read keeps the last values and logs the error. onChange calls the listener after
// a refresh that changed a value.
export type RunnerSettings = {
  current: () => TeamSettings;
  refresh: () => Promise<void>;
  onChange: (listener: (next: TeamSettings, prev: TeamSettings) => void) => void;
};

// Settings that do not change: the defaults with the given values over them. A key with undefined keeps the default.
// For a runner with no api read, and for the tests.
export function fixedSettings(over: { [K in keyof TeamSettings]?: TeamSettings[K] | undefined } = {}): RunnerSettings {
  const given = Object.fromEntries(Object.entries(over).filter(([, value]) => value !== undefined));
  const settings: TeamSettings = { ...DEFAULT_TEAM_SETTINGS, ...given };
  return { current: () => settings, refresh: async () => {}, onChange: () => {} };
}

// The --max-runs flag of serve as a number, or undefined with no flag. Throws on a flag that is not a whole number
// of 1 or more.
export function maxRunsFlag(flag: string | undefined): number | undefined {
  if (flag === undefined) return undefined;
  const maxRuns = /^\d+$/.test(flag) ? Number(flag) : NaN;
  if (!Number.isSafeInteger(maxRuns) || maxRuns < 1) throw new Error("--max-runs must be a whole number of 1 or more.");
  return maxRuns;
}

// The settings of the team of the runner, from the api. read: GET /teams/:team/settings of the team. maxRuns: the
// --max-runs flag of serve, over max_runs of the store.
export function createTeamSettings({
  read,
  maxRuns,
  log,
}: {
  read: () => Promise<SettingsVersion>;
  maxRuns?: number;
  log: (message: string) => void;
}): RunnerSettings & { start: () => Promise<string[]> } {
  let settings: TeamSettings = withFlag(DEFAULT_TEAM_SETTINGS);
  // The number of the version of settings, or null for DEFAULT_TEAM_SETTINGS.
  let version: number | null = null;
  const listeners: ((next: TeamSettings, prev: TeamSettings) => void)[] = [];
  // The read in progress, and whether a change came during it: the read that ends last is the newest.
  let reading: Promise<void> | null = null;
  let again = false;

  function withFlag(stored: TeamSettings): TeamSettings {
    return maxRuns === undefined ? stored : { ...stored, maxRuns };
  }

  // The current version, or null when the team has no settings version: the 404 of the settings route. Throws on
  // another error, also on a 404 with another body, for example from an api with no settings route. Readers: start,
  // which uses the defaults for null, and readOnce, which uses null only before the first version.
  async function fetchVersion(): Promise<SettingsVersion | null> {
    try {
      return await read();
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 404 && err.body?.error === NO_VERSION_ERROR) return null;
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

  // One read. It logs a line for each changed value, and calls the listeners.
  async function readOnce(): Promise<void> {
    let next: SettingsVersion | null;
    try {
      next = await fetchVersion();
      // The api does not delete a version. A team with a version that gives no version is a failed read.
      if (next === null && version !== null) throw new Error("the api gives no settings version");
    } catch (err) {
      log(`settings: the read failed, so the runner keeps the values of ${version === null ? "the defaults" : `store v${version}`}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const prev = settings;
    version = next?.number ?? null;
    settings = withFlag(next?.settings ?? DEFAULT_TEAM_SETTINGS);
    const changed = KEYS.filter((key) => show(key, prev) !== show(key, settings));
    for (const key of changed) log(`settings: ${line(key)}`);
    if (changed.length > 0) for (const listener of listeners) listener(settings, prev);
  }

  return {
    // The read at the start of serve. Returns the lines of the start log: each setting, its value and its source.
    // Throws when the read fails with an error other than the 404 of no settings version: the runner does not start.
    async start() {
      const first = await fetchVersion();
      version = first?.number ?? null;
      settings = withFlag(first?.settings ?? DEFAULT_TEAM_SETTINGS);
      return KEYS.map(line);
    },
    current: () => settings,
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
  if (key === "mergeHoldPaths") return (value as string[]).length > 0 ? (value as string[]).join(", ") : "none";
  if (key === "releaseTestPr") return value === null ? "none" : `#${value}`;
  return String(value);
}
