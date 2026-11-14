import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutoMerge, DEFAULT_TEAM_SETTINGS, DevAfterScoping, HandoffAfterDev, MergeMain, mergeVerdict } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { AUTO_MERGE, CONFIG_PATH, configLog, DEFAULT_CONFIG, DEV_AFTER_SCOPING, HANDOFF_AFTER_DEV, loadConfig, MERGE_MAIN, parseConfig, withMaxRunsFlag } from "../src/config.ts";

const HOLD_PATHS = [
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
  "watchtower.yaml",
];

describe("config", () => {
  it("reads merge_main", () => {
    for (const mode of ["never", "conflicts", "always"] as const) {
      expect(parseConfig(`merge_main: ${mode}\n`).config).toEqual({ ...DEFAULT_CONFIG, mergeMain: mode });
    }
  });

  it("reads handoff_after_dev next to merge_main", () => {
    for (const mode of ["auto", "manual"] as const) {
      expect(parseConfig(`handoff_after_dev: ${mode}\n`).config).toEqual({ ...DEFAULT_CONFIG, handoffAfterDev: mode });
    }
    expect(parseConfig("merge_main: never\nhandoff_after_dev: manual\n")).toEqual({
      config: { ...DEFAULT_CONFIG, mergeMain: "never", handoffAfterDev: "manual" },
      set: ["merge_main", "handoff_after_dev"],
    });
  });

  it("reads dev_after_scoping, manual by default", () => {
    expect(DEFAULT_CONFIG.devAfterScoping).toBe("manual");
    for (const mode of ["auto", "manual"] as const) {
      expect(parseConfig(`dev_after_scoping: ${mode}\n`)).toEqual({
        config: { ...DEFAULT_CONFIG, devAfterScoping: mode },
        set: ["dev_after_scoping"],
      });
    }
    expect(() => parseConfig("dev_after_scoping: always\n")).toThrow("dev_after_scoping must be one of auto, manual.");
  });

  it("reads auto_merge and merge_hold_paths", () => {
    for (const mode of ["never", "rules"] as const) {
      expect(parseConfig(`auto_merge: ${mode}\n`)).toEqual({ config: { ...DEFAULT_CONFIG, autoMerge: mode }, set: ["auto_merge"] });
    }
    expect(parseConfig("merge_hold_paths:\n  - docs/**\n  - Makefile\n")).toEqual({
      config: { ...DEFAULT_CONFIG, mergeHoldPaths: ["docs/**", "Makefile"] },
      set: ["merge_hold_paths"],
    });
    expect(parseConfig("merge_hold_paths: []\n").config.mergeHoldPaths).toEqual([]);
  });

  it("defaults auto_merge to never and merge_hold_paths to the paths that a person merges", () => {
    expect(DEFAULT_CONFIG.autoMerge).toBe("never");
    expect(DEFAULT_CONFIG.mergeHoldPaths).toEqual(HOLD_PATHS);
    expect(parseConfig("merge_main: never\n").config).toMatchObject({ autoMerge: "never", mergeHoldPaths: HOLD_PATHS });
  });

  // DEFAULT_TEAM_SETTINGS is the one source of the default hold paths (ADR 0036). The runner adds watchtower.yaml.
  it("holds each default hold path of DEFAULT_TEAM_SETTINGS and watchtower.yaml under the default config", () => {
    for (const path of DEFAULT_TEAM_SETTINGS.mergeHoldPaths) expect(DEFAULT_CONFIG.mergeHoldPaths).toContain(path);
    expect(DEFAULT_CONFIG.mergeHoldPaths).toContain("watchtower.yaml");
  });

  // A team with no settings version gets DEFAULT_TEAM_SETTINGS (ADR 0036): the runner with no config file has the same values.
  it("has the values of DEFAULT_TEAM_SETTINGS under the default config, apart from the hold paths", () => {
    expect(DEFAULT_TEAM_SETTINGS).toEqual({ ...DEFAULT_CONFIG, mergeHoldPaths: DEFAULT_TEAM_SETTINGS.mergeHoldPaths });
  });

  // A change to the merge rule, the merge check, the publish check, the test tools, the search session, the push gate or this
  // config goes to a person.
  it("holds a PR that touches the merge rule, the merge check, the publish check, the test tools, the search session, the push gate or the config under the default config", () => {
    const head = "a".repeat(40);
    const id = "00000000-0000-4000-8000-000000000000";
    const round = { id, repo: "o/r", pr: 1, headSha: head, reviewerRunId: id, coversSha: head, findings: [], createdAt: "2026-10-31T00:00:00.000Z" };
    for (const file of ["packages/contract/src/merge.ts", "packages/runner/src/gate.ts", "packages/runner/src/config.ts", "packages/runner/src/merge-check.ts", "packages/runner/src/publish-check.ts", "packages/runner/src/test-tools.ts", "packages/runner/src/pr-url.ts", "packages/runner/src/search.ts"]) {
      const verdict = mergeVerdict({
        pr: { base: "main", defaultBranch: "main", draft: false, state: "OPEN", headSha: head, mergeable: true },
        checks: [{ name: "test", conclusion: "success" }],
        round,
        ownCommits: [],
        files: ["packages/runner/src/runner.ts", file],
        openQuestions: 0,
        config: { autoMerge: "rules", holdPaths: DEFAULT_CONFIG.mergeHoldPaths },
      });
      expect(verdict).toEqual({ decision: "hold", reasons: [`the PR touches hold paths: ${file}`] });
    }
  });

  it("gives the defaults for an empty file and a file that does not exist, and says when it read the file", async () => {
    expect(parseConfig("# no settings\n")).toEqual({ config: DEFAULT_CONFIG, set: [] });
    const dir = await mkdtemp(join(tmpdir(), "wt-config-"));
    expect(await loadConfig(join(dir, "watchtower.yaml"))).toEqual({ config: DEFAULT_CONFIG, read: false, set: [] });
    await writeFile(join(dir, "watchtower.yaml"), "merge_main: never\n");
    expect(await loadConfig(join(dir, "watchtower.yaml"))).toEqual({ config: { ...DEFAULT_CONFIG, mergeMain: "never" }, read: true, set: ["merge_main"] });
  });

  it("throws on an unknown value, an unknown key and a file that is not a map", () => {
    expect(() => parseConfig("merge_main: sometimes\n")).toThrow("merge_main must be one of never, conflicts, always.");
    expect(() => parseConfig("handoff_after_dev: always\n")).toThrow("handoff_after_dev must be one of auto, manual.");
    expect(() => parseConfig("handoff_after_dev: true\n")).toThrow("handoff_after_dev must be one of auto, manual.");
    expect(() => parseConfig("auto_merge: always\n")).toThrow("auto_merge must be one of never, rules.");
    expect(() => parseConfig("merge_hold_paths: docs/**\n")).toThrow("merge_hold_paths must be a list of globs.");
    expect(() => parseConfig("merge_hold_paths:\n  - 3\n")).toThrow("merge_hold_paths must be a list of globs.");
    expect(() => parseConfig("merge_hold_paths:\n  - ''\n")).toThrow("merge_hold_paths must be a list of globs.");
    expect(() => parseConfig("auto_merg: rules\n")).toThrow("unknown setting auto_merg.");
    for (const glob of ["/docs/**", "./docs/**", "docs/", "docs/{a,b}/**", "docs/[ab].md", "!docs/**", "docs/}", "docs/a]", " docs/**", "docs/** "]) {
      expect(() => parseConfig(`merge_hold_paths:\n  - "${glob}"\n`)).toThrow(`merge_hold_paths glob ${glob} is not supported.`);
    }
    expect(() => parseConfig("merge_hold_paths:\n  - 'docs\\adrs\\**'\n")).toThrow("merge_hold_paths glob docs\\adrs\\** is not supported.");
    expect(() => parseConfig("merge_mian: never\n")).toThrow("unknown setting merge_mian.");
    expect(() => parseConfig("- never\n")).toThrow("must be a map of settings.");
  });

  it("gives each setting and its source for the start log", () => {
    const config = { mergeMain: "always", handoffAfterDev: "manual", devAfterScoping: "auto", autoMerge: "rules", mergeHoldPaths: ["docs/**", "Makefile"], releaseTestPr: 123, maxRuns: 3 } as const;
    const set = ["merge_main", "handoff_after_dev", "dev_after_scoping", "auto_merge", "merge_hold_paths", "release_test_pr", "max_runs"] as const;
    expect(configLog({ config: { ...config, mergeHoldPaths: [...config.mergeHoldPaths] }, read: true, set: [...set] }, "/r/watchtower.yaml")).toEqual([
      "merge_main: always (/r/watchtower.yaml)",
      "handoff_after_dev: manual (/r/watchtower.yaml)",
      "dev_after_scoping: auto (/r/watchtower.yaml)",
      "auto_merge: rules (/r/watchtower.yaml)",
      "merge_hold_paths: docs/**, Makefile (/r/watchtower.yaml)",
      "release_test_pr: #123 (/r/watchtower.yaml)",
      "max_runs: 3 (/r/watchtower.yaml)",
    ]);
    expect(configLog({ config: DEFAULT_CONFIG, read: false, set: [] }, "/r/watchtower.yaml")).toEqual([
      "merge_main: conflicts (default: /r/watchtower.yaml does not exist)",
      "handoff_after_dev: auto (default: /r/watchtower.yaml does not exist)",
      "dev_after_scoping: manual (default: /r/watchtower.yaml does not exist)",
      "auto_merge: never (default: /r/watchtower.yaml does not exist)",
      `merge_hold_paths: ${HOLD_PATHS.join(", ")} (default: /r/watchtower.yaml does not exist)`,
      "release_test_pr: none (default: /r/watchtower.yaml does not exist)",
      "max_runs: 5 (default: /r/watchtower.yaml does not exist)",
    ]);
  });

  it("says none for an empty merge_hold_paths in the start log", () => {
    expect(configLog({ ...parseConfig("merge_hold_paths: []\n"), read: true }, "/r/watchtower.yaml")).toContain("merge_hold_paths: none (/r/watchtower.yaml)");
  });

  it("says that a setting has the default when the file does not set it", () => {
    expect(configLog({ ...parseConfig("merge_main: always\n", "/r/watchtower.yaml"), read: true }, "/r/watchtower.yaml")).toEqual([
      "merge_main: always (/r/watchtower.yaml)",
      "handoff_after_dev: auto (default: not set in /r/watchtower.yaml)",
      "dev_after_scoping: manual (default: not set in /r/watchtower.yaml)",
      "auto_merge: never (default: not set in /r/watchtower.yaml)",
      `merge_hold_paths: ${HOLD_PATHS.join(", ")} (default: not set in /r/watchtower.yaml)`,
      "release_test_pr: none (default: not set in /r/watchtower.yaml)",
      "max_runs: 5 (default: not set in /r/watchtower.yaml)",
    ]);
  });

  // ADR 0027: the test PR of the check runs.
  it("reads release_test_pr as the number of a PR, and no value as not set", () => {
    expect(DEFAULT_CONFIG.releaseTestPr).toBeNull();
    expect(parseConfig("release_test_pr: 123\n")).toEqual({ config: { ...DEFAULT_CONFIG, releaseTestPr: 123 }, set: ["release_test_pr"] });
    expect(parseConfig("release_test_pr:\n").config.releaseTestPr).toBeNull();
    for (const value of ["0", "-1", "1.5", '"123"', "'#123'", "[1]", "true"]) {
      expect(() => parseConfig(`release_test_pr: ${value}\n`), value).toThrow("release_test_pr must be the number of a PR in WATCHTOWER_REPO.");
    }
  });

  it("reads max_runs as a whole number of 1 or more, 5 by default", () => {
    expect(DEFAULT_CONFIG.maxRuns).toBe(5);
    expect(parseConfig("max_runs: 3\n")).toEqual({ config: { ...DEFAULT_CONFIG, maxRuns: 3 }, set: ["max_runs"] });
    for (const value of ["0", "-1", "1.5", '"3"', "", "[3]", "true"]) {
      expect(() => parseConfig(`max_runs: ${value}\n`, "watchtower.yaml"), value).toThrow(
        "watchtower.yaml: max_runs must be a whole number of 1 or more.",
      );
    }
  });

  it("puts the --max-runs flag over max_runs of the file, and the file over the default", () => {
    const file = { ...parseConfig("max_runs: 3\n"), read: true };
    const none = { ...parseConfig("merge_main: never\n"), read: true };
    const line = (loaded: Parameters<typeof configLog>[0]) => configLog(loaded, "/r/watchtower.yaml").at(-1);
    expect(withMaxRunsFlag(file, "7").config.maxRuns).toBe(7);
    expect(line(withMaxRunsFlag(file, "7"))).toBe("max_runs: 7 (flag --max-runs)");
    expect(withMaxRunsFlag(file, undefined).config.maxRuns).toBe(3);
    expect(line(withMaxRunsFlag(file, undefined))).toBe("max_runs: 3 (/r/watchtower.yaml)");
    expect(withMaxRunsFlag(none, undefined).config.maxRuns).toBe(5);
    expect(line(withMaxRunsFlag(none, undefined))).toBe("max_runs: 5 (default: not set in /r/watchtower.yaml)");
    expect(line(withMaxRunsFlag({ config: DEFAULT_CONFIG, read: false, set: [] }, "2"))).toBe("max_runs: 2 (flag --max-runs)");
    for (const flag of ["0", "-1", "1.5", "", "x", "1e2"]) {
      expect(() => withMaxRunsFlag(file, flag), flag).toThrow("--max-runs must be a whole number of 1 or more.");
    }
  });

  it("names the file in a YAML syntax error", () => {
    expect(() => parseConfig("merge_main: never\nmerge_main: always\n", "x.yaml")).toThrow(/^x\.yaml: /);
  });

  // readFile, not loadConfig: a CONFIG_PATH that does not point at the file throws.
  it("reads the watchtower.yaml of the repo at CONFIG_PATH", async () => {
    const { config } = parseConfig(await readFile(CONFIG_PATH, "utf8"), CONFIG_PATH);
    expect(MERGE_MAIN).toContain(config.mergeMain);
    expect(HANDOFF_AFTER_DEV).toContain(config.handoffAfterDev);
    expect(DEV_AFTER_SCOPING).toContain(config.devAfterScoping);
    expect(AUTO_MERGE).toContain(config.autoMerge);
    expect(config.mergeHoldPaths).toEqual(DEFAULT_CONFIG.mergeHoldPaths);
  });

  // The contract enums of the settings of the store (ADR 0036) have the values of the config lists. The seed of WT
  // version 1 copies the values of one day, so no test compares it with watchtower.yaml: the api settings test pins it.
  it("the settings enums of the contract have the values of the config lists", () => {
    expect(MergeMain.options).toEqual([...MERGE_MAIN]);
    expect(HandoffAfterDev.options).toEqual([...HANDOFF_AFTER_DEV]);
    expect(DevAfterScoping.options).toEqual([...DEV_AFTER_SCOPING]);
    expect(AutoMerge.options).toEqual([...AUTO_MERGE]);
  });
});
