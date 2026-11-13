import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { Team } from "@watchtower/contract";

// When the runner queues a merge run on an open PR that is behind origin/<prBase> (ADR 0013).
// never: no merge run. conflicts: only when a merge of origin/<prBase> has conflicts. always: on each new
// commit of origin/<prBase>. A merge run that the user starts runs in each mode.
export const MERGE_MAIN = ["never", "conflicts", "always"] as const;
export type MergeMain = (typeof MERGE_MAIN)[number];

// Whether the runner queues a handoff run on the watch when an implementation run ends done with a PR, or when a
// merge run ends done, the PR has none and its last dev run ended done with it.
// auto: the runner queues it. manual: the user starts it from the watch page.
export const HANDOFF_AFTER_DEV = ["auto", "manual"] as const;
export type HandoffAfterDev = (typeof HANDOFF_AFTER_DEV)[number];

// Whether the runner queues a dev run for each published issue in Todo when the publish of a scoping run ends it
// done. auto: the runner queues them. manual: the user starts each dev run.
export const DEV_AFTER_SCOPING = ["auto", "manual"] as const;
export type DevAfterScoping = (typeof DEV_AFTER_SCOPING)[number];

// Whether the runner merges a PR that passes the merge rule (mergeVerdict in the contract, ADR 0021).
// never: the runner merges no PR. rules: the merge check of the runner (merge-check.ts) merges a PR when the rule
// gives merge. With either value, the check stores the verdict on the watch.
export const AUTO_MERGE = ["never", "rules"] as const;
export type AutoMerge = (typeof AUTO_MERGE)[number];

export type Config = {
  mergeMain: MergeMain;
  handoffAfterDev: HandoffAfterDev;
  devAfterScoping: DevAfterScoping;
  autoMerge: AutoMerge;
  mergeHoldPaths: string[];
  // The number of the test PR in WATCHTOWER_REPO: a check run gets the test tools, which write only to this PR and
  // its watch (ADR 0027). Null: a check run has no test tools.
  releaseTestPr: number | null;
  // The most agent turns of the runner at a time: claimed runs and resume turns. The --max-runs flag of serve
  // goes over it (withMaxRunsFlag).
  maxRuns: number;
};

// The globs of the paths that hold a PR from a merge by the runner: a person merges it. They include the merge
// rule, the merge check, the publish check (ADR 0026), the test tools and pr-url.ts, which their gate uses (ADR 0027),
// the search session (ADR 0030), the push gate and this config: a change to them goes to a person. They are paths of the watchtower repo: a runner
// with another target repo sets merge_hold_paths.
export const DEFAULT_MERGE_HOLD_PATHS: readonly string[] = [
  "docs/adrs/**",
  ".github/**",
  ".devcontainer/**",
  "watchtower.yaml",
  "packages/api/migrations/**",
  "packages/contract/src/merge.ts",
  "packages/runner/src/gate.ts",
  "packages/runner/src/config.ts",
  "packages/runner/src/merge-check.ts",
  "packages/runner/src/publish-check.ts",
  "packages/runner/src/test-tools.ts",
  "packages/runner/src/pr-url.ts",
  "packages/runner/src/search.ts",
];

export const DEFAULT_CONFIG: Config = {
  mergeMain: "conflicts",
  handoffAfterDev: "auto",
  devAfterScoping: "manual",
  autoMerge: "never",
  mergeHoldPaths: [...DEFAULT_MERGE_HOLD_PATHS],
  releaseTestPr: null,
  maxRuns: 5,
};

// The values of each setting of watchtower.yaml that takes one of a list of values.
const SETTINGS = {
  merge_main: MERGE_MAIN,
  handoff_after_dev: HANDOFF_AFTER_DEV,
  dev_after_scoping: DEV_AFTER_SCOPING,
  auto_merge: AUTO_MERGE,
} as const;
export type Setting = keyof typeof SETTINGS | "merge_hold_paths" | "release_test_pr" | "max_runs";

// The config and the settings that the file sets. read is false when the file does not exist. flags: the
// settings that a flag of serve sets, over the file.
export type LoadedConfig = { config: Config; read: boolean; set: Setting[]; flags?: Setting[] };

// watchtower.yaml at the root of this checkout, not of the target repo of the runner.
export const CONFIG_PATH = fileURLToPath(new URL("../../../watchtower.yaml", import.meta.url));

// The config of the runner, from the file at path. A file that does not exist gives DEFAULT_CONFIG, with read
// false. Throws on a key or a value that the runner does not know.
export async function loadConfig(path: string): Promise<LoadedConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return { config: DEFAULT_CONFIG, read: false, set: [] };
    throw err;
  }
  return { ...parseConfig(text, path), read: true };
}

// The lines of the start log: each setting, its value and its source. A setting that the file does not set
// has the default.
export function configLog({ config, read, set, flags = [] }: LoadedConfig, path = CONFIG_PATH): string[] {
  const source = (key: Setting) =>
    flags.includes(key)
      ? `flag --${key.replaceAll("_", "-")}`
      : !read
        ? `default: ${path} does not exist`
        : set.includes(key)
          ? path
          : `default: not set in ${path}`;
  return [
    `merge_main: ${config.mergeMain} (${source("merge_main")})`,
    `handoff_after_dev: ${config.handoffAfterDev} (${source("handoff_after_dev")})`,
    `dev_after_scoping: ${config.devAfterScoping} (${source("dev_after_scoping")})`,
    `auto_merge: ${config.autoMerge} (${source("auto_merge")})`,
    `merge_hold_paths: ${config.mergeHoldPaths.length > 0 ? config.mergeHoldPaths.join(", ") : "none"} (${source("merge_hold_paths")})`,
    `release_test_pr: ${config.releaseTestPr === null ? "none" : `#${config.releaseTestPr}`} (${source("release_test_pr")})`,
    `max_runs: ${config.maxRuns} (${source("max_runs")})`,
  ];
}

// The loaded config with the --max-runs flag of serve over max_runs of the file. No flag (undefined) leaves the
// file or the default. Throws on a flag that is not a whole number of 1 or more.
export function withMaxRunsFlag(loaded: LoadedConfig, flag: string | undefined): LoadedConfig {
  if (flag === undefined) return loaded;
  const maxRuns = /^\d+$/.test(flag) ? Number(flag) : NaN;
  if (!Number.isSafeInteger(maxRuns) || maxRuns < 1) throw new Error("--max-runs must be a whole number of 1 or more.");
  return { ...loaded, config: { ...loaded.config, maxRuns }, flags: [...(loaded.flags ?? []), "max_runs"] };
}

// The config from the text of the file, and the settings that the text sets.
export function parseConfig(text: string, path = "watchtower.yaml"): { config: Config; set: Setting[] } {
  let doc: unknown;
  try {
    doc = parse(text) ?? {};
  } catch (err) {
    throw new Error(`${path}: ${(err as Error).message}`);
  }
  if (typeof doc !== "object" || Array.isArray(doc)) throw new Error(`${path} must be a map of settings.`);
  const config = { ...DEFAULT_CONFIG, mergeHoldPaths: [...DEFAULT_CONFIG.mergeHoldPaths] };
  const set: Setting[] = [];
  for (const [key, value] of Object.entries(doc as Record<string, unknown>)) {
    if (key === "merge_hold_paths") {
      if (!Array.isArray(value) || !value.every((glob) => typeof glob === "string" && glob.length > 0)) {
        throw new Error(`${path}: merge_hold_paths must be a list of globs.`);
      }
      // globRegex knows only **, * and ?, over a path relative to the repo root.
      const bad = value.find((glob: string) => /^\.?\/|\/$|^\s|\s$|[{}[\]!\\]/.test(glob));
      if (bad !== undefined) {
        throw new Error(`${path}: merge_hold_paths glob ${bad} is not supported. Use **, * and ? in a path from the repo root.`);
      }
      config.mergeHoldPaths = value;
      set.push(key);
      continue;
    }
    if (key === "release_test_pr") {
      // No value is the same as no setting: the check run has no test tools.
      if (value !== null && !(Number.isSafeInteger(value) && (value as number) > 0)) {
        throw new Error(`${path}: release_test_pr must be the number of a PR in WATCHTOWER_REPO.`);
      }
      config.releaseTestPr = value as number | null;
      set.push(key);
      continue;
    }
    if (key === "max_runs") {
      if (!(Number.isSafeInteger(value) && (value as number) >= 1)) {
        throw new Error(`${path}: max_runs must be a whole number of 1 or more.`);
      }
      config.maxRuns = value as number;
      set.push(key);
      continue;
    }
    if (!Object.hasOwn(SETTINGS, key)) throw new Error(`${path}: unknown setting ${key}.`);
    const values: readonly string[] = SETTINGS[key as keyof typeof SETTINGS];
    if (!values.includes(value as string)) throw new Error(`${path}: ${key} must be one of ${values.join(", ")}.`);
    if (key === "merge_main") config.mergeMain = value as MergeMain;
    else if (key === "handoff_after_dev") config.handoffAfterDev = value as HandoffAfterDev;
    else if (key === "dev_after_scoping") config.devAfterScoping = value as DevAfterScoping;
    else config.autoMerge = value as AutoMerge;
    set.push(key as Setting);
  }
  return { config, set };
}

// The team of the runner (ADR 0033): WATCHTOWER_TEAM, else WT. The runs load the bundle of this team (ADR 0034). Only
// this function reads WATCHTOWER_TEAM, so that WT-427 can change its default in one place. Throws on a value that is
// not a team of the contract: the api refuses it, so no turn could load a bundle.
export function teamFromEnv(env: NodeJS.ProcessEnv): Team {
  const value = env.WATCHTOWER_TEAM || "WT";
  const team = Team.safeParse(value);
  if (!team.success) throw new Error(`WATCHTOWER_TEAM must be one of ${Team.options.join(", ")}, not "${value}".`);
  return team.data;
}
