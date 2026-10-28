import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONFIG_PATH, configLog, DEFAULT_CONFIG, HANDOFF_AFTER_DEV, loadConfig, MERGE_MAIN, parseConfig } from "../src/config.ts";

describe("config", () => {
  it("reads merge_main", () => {
    for (const mode of ["never", "conflicts", "always"] as const) {
      expect(parseConfig(`merge_main: ${mode}\n`).config).toEqual({ mergeMain: mode, handoffAfterDev: "auto" });
    }
  });

  it("reads handoff_after_dev next to merge_main", () => {
    for (const mode of ["auto", "manual"] as const) {
      expect(parseConfig(`handoff_after_dev: ${mode}\n`).config).toEqual({ mergeMain: "conflicts", handoffAfterDev: mode });
    }
    expect(parseConfig("merge_main: never\nhandoff_after_dev: manual\n")).toEqual({
      config: { mergeMain: "never", handoffAfterDev: "manual" },
      set: ["merge_main", "handoff_after_dev"],
    });
  });

  it("gives the defaults for an empty file and a file that does not exist, and says when it read the file", async () => {
    expect(parseConfig("# no settings\n")).toEqual({ config: DEFAULT_CONFIG, set: [] });
    const dir = await mkdtemp(join(tmpdir(), "wt-config-"));
    expect(await loadConfig(join(dir, "watchtower.yaml"))).toEqual({ config: { mergeMain: "conflicts", handoffAfterDev: "auto" }, read: false, set: [] });
    await writeFile(join(dir, "watchtower.yaml"), "merge_main: never\n");
    expect(await loadConfig(join(dir, "watchtower.yaml"))).toEqual({ config: { mergeMain: "never", handoffAfterDev: "auto" }, read: true, set: ["merge_main"] });
  });

  it("throws on an unknown value, an unknown key and a file that is not a map", () => {
    expect(() => parseConfig("merge_main: sometimes\n")).toThrow("merge_main must be one of never, conflicts, always.");
    expect(() => parseConfig("handoff_after_dev: always\n")).toThrow("handoff_after_dev must be one of auto, manual.");
    expect(() => parseConfig("handoff_after_dev: true\n")).toThrow("handoff_after_dev must be one of auto, manual.");
    expect(() => parseConfig("merge_mian: never\n")).toThrow("unknown setting merge_mian.");
    expect(() => parseConfig("- never\n")).toThrow("must be a map of settings.");
  });

  it("gives each setting and its source for the start log", () => {
    expect(configLog({ config: { mergeMain: "always", handoffAfterDev: "manual" }, read: true, set: ["merge_main", "handoff_after_dev"] }, "/r/watchtower.yaml")).toEqual([
      "merge_main: always (/r/watchtower.yaml)",
      "handoff_after_dev: manual (/r/watchtower.yaml)",
    ]);
    expect(configLog({ config: DEFAULT_CONFIG, read: false, set: [] }, "/r/watchtower.yaml")).toEqual([
      "merge_main: conflicts (default: /r/watchtower.yaml does not exist)",
      "handoff_after_dev: auto (default: /r/watchtower.yaml does not exist)",
    ]);
  });

  it("says that a setting has the default when the file does not set it", () => {
    expect(configLog({ ...parseConfig("merge_main: always\n", "/r/watchtower.yaml"), read: true }, "/r/watchtower.yaml")).toEqual([
      "merge_main: always (/r/watchtower.yaml)",
      "handoff_after_dev: auto (default: not set in /r/watchtower.yaml)",
    ]);
  });

  it("names the file in a YAML syntax error", () => {
    expect(() => parseConfig("merge_main: never\nmerge_main: always\n", "x.yaml")).toThrow(/^x\.yaml: /);
  });

  // readFile, not loadConfig: a CONFIG_PATH that does not point at the file throws.
  it("reads the watchtower.yaml of the repo at CONFIG_PATH", async () => {
    const { config } = parseConfig(await readFile(CONFIG_PATH, "utf8"), CONFIG_PATH);
    expect(MERGE_MAIN).toContain(config.mergeMain);
    expect(HANDOFF_AFTER_DEV).toContain(config.handoffAfterDev);
  });
});
