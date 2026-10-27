import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONFIG_PATH, DEFAULT_CONFIG, loadConfig, MERGE_MAIN, parseConfig } from "../src/config.ts";

describe("config", () => {
  it("reads merge_main", () => {
    for (const mode of ["never", "conflicts", "always"] as const) {
      expect(parseConfig(`merge_main: ${mode}\n`)).toEqual({ mergeMain: mode });
    }
  });

  it("gives the defaults for an empty file and a file that does not exist, and says when it read the file", async () => {
    expect(parseConfig("# no settings\n")).toEqual(DEFAULT_CONFIG);
    const dir = await mkdtemp(join(tmpdir(), "wt-config-"));
    expect(await loadConfig(join(dir, "watchtower.yaml"))).toEqual({ config: { mergeMain: "conflicts" }, read: false });
    await writeFile(join(dir, "watchtower.yaml"), "merge_main: never\n");
    expect(await loadConfig(join(dir, "watchtower.yaml"))).toEqual({ config: { mergeMain: "never" }, read: true });
  });

  it("throws on an unknown value, an unknown key and a file that is not a map", () => {
    expect(() => parseConfig("merge_main: sometimes\n")).toThrow("merge_main must be one of never, conflicts, always.");
    expect(() => parseConfig("merge_mian: never\n")).toThrow("unknown setting merge_mian.");
    expect(() => parseConfig("- never\n")).toThrow("must be a map of settings.");
  });

  it("names the file in a YAML syntax error", () => {
    expect(() => parseConfig("merge_main: never\nmerge_main: always\n", "x.yaml")).toThrow(/^x\.yaml: /);
  });

  // readFile, not loadConfig: a CONFIG_PATH that does not point at the file throws.
  it("reads the watchtower.yaml of the repo at CONFIG_PATH", async () => {
    const config = parseConfig(await readFile(CONFIG_PATH, "utf8"), CONFIG_PATH);
    expect(MERGE_MAIN).toContain(config.mergeMain);
  });
});
