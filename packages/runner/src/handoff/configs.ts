import { checkHandoffFiles, type HandoffConfig } from "@watchtower/contract";
import { DEFAULT_HANDOFF } from "./blocks.ts";

// The most versions whose handoff config the cache keeps.
const CACHE_MAX = 16;

// The handoff config of each bundle version (ADR 0034): the blocks and the shape table of its handoff files. A version
// does not change, so the cache keeps the config by the ID of the version. A version with no handoff files, a version
// from before WT-949, gets the default files of the runner. A version whose handoff files fail the checks
// (checkHandoffFiles) gets the last good config, the default before the first one, and logs one line for each version.
export function createHandoffConfigs({ log }: { log: (message: string) => void }) {
  const cache = new Map<string, HandoffConfig>();
  // The config of the newest version that passed the checks.
  let lastGood: { config: HandoffConfig; number: number } | null = null;

  function forVersion(version: { id: string; number: number; bundle: string; files: { path: string; content: string }[] }): HandoffConfig {
    const cached = cache.get(version.id);
    if (cached) return cached;
    const checked = checkHandoffFiles(version.files);
    let config: HandoffConfig;
    if (checked === null) {
      config = DEFAULT_HANDOFF;
      log(`bundle: version ${version.number} of ${version.bundle} has no handoff files: the handoff runs get the default files of the runner`);
    } else if ("errors" in checked) {
      config = lastGood?.config ?? DEFAULT_HANDOFF;
      const with_ = lastGood ? `the handoff files of version ${lastGood.number}` : "the default handoff files of the runner";
      log(`bundle: version ${version.number} of ${version.bundle}: the handoff files fail the checks, so the handoff runs get ${with_}: ${checked.errors.join("; ")}`);
    } else {
      config = checked.config;
      if (!lastGood || version.number >= lastGood.number) lastGood = { config, number: version.number };
    }
    cache.set(version.id, config);
    // A Map keeps the order of the inserts: the first key is the oldest.
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
    return config;
  }

  return { forVersion };
}

export type HandoffConfigs = ReturnType<typeof createHandoffConfigs>;
