import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, loadConfig, parseConfig } from "../src/config.ts";

describe("config", () => {
  it("reads merge_main", () => {
    for (const mode of ["never", "conflicts", "always"] as const) {
      expect(parseConfig(`merge_main: ${mode}\n`)).toEqual({ mergeMain: mode });
    }
  });

  it("gives the defaults for an empty file and a file that does not exist", async () => {
    expect(parseConfig("# no settings\n")).toEqual(DEFAULT_CONFIG);
    const dir = await mkdtemp(join(tmpdir(), "wt-config-"));
    expect(await loadConfig(join(dir, "watchtower.yaml"))).toEqual({ mergeMain: "conflicts" });
    await writeFile(join(dir, "watchtower.yaml"), "merge_main: never\n");
    expect(await loadConfig(join(dir, "watchtower.yaml"))).toEqual({ mergeMain: "never" });
  });

  it("throws on an unknown value, an unknown key and a file that is not a map", () => {
    expect(() => parseConfig("merge_main: sometimes\n")).toThrow("merge_main must be one of never, conflicts, always.");
    expect(() => parseConfig("merge_mian: never\n")).toThrow("unknown setting merge_mian.");
    expect(() => parseConfig("- never\n")).toThrow("must be a map of settings.");
  });

  it("reads the watchtower.yaml of the repo", async () => {
    const path = new URL("../../../watchtower.yaml", import.meta.url);
    expect(await loadConfig(path.pathname)).toEqual({ mergeMain: "conflicts" });
  });
});
