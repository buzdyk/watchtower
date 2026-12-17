import { checkHandoffFiles, type HandoffConfig } from "@watchtower/contract";

// The most versions whose handoff config the cache keeps.
const CACHE_MAX = 16;

// The handoff config of a version, or the error of a version that has no config.
export type HandoffConfigResult = { config: HandoffConfig } | { error: string };

// The handoff config of each bundle version (ADR 0034): the blocks and the shape table of its handoff files. The runner
// has no handoff files of its own. A version does not change, so the cache keeps the config by the ID of the version. A
// version with no handoff files gets an error. A version whose handoff files fail the checks (checkHandoffFiles) gets
// the last good config of its bundle since the runner started, and logs one line for each version. With no last good
// config, it gets an error. The cache keeps no error: a later good version of the bundle can give a last good config.
export function createHandoffConfigs({ log }: { log: (message: string) => void }) {
  const cache = new Map<string, HandoffConfig>();
  // By bundle: the config of the newest version that passed the checks. The numbers of two bundles do not compare.
  const lastGood = new Map<string, { config: HandoffConfig; number: number }>();

  function forVersion(version: { id: string; number: number; bundle: string; files: { path: string; content: string }[] }): HandoffConfigResult {
    const cached = cache.get(version.id);
    if (cached) return { config: cached };
    const checked = checkHandoffFiles(version.files);
    const good = lastGood.get(version.bundle);
    const name = `version ${version.number} of bundle ${version.bundle}`;
    const fix = `A handoff run needs them: write them in /bundles/${version.bundle}.`;
    if (checked === null) return { error: `No handoff files: ${name} has no handoff files. ${fix}` };
    let config: HandoffConfig;
    if ("errors" in checked) {
      if (!good) return { error: `No handoff files: the handoff files of ${name} fail the checks, and the runner has no good version of the bundle since its start: ${checked.errors.join("; ")}. ${fix}` };
      config = good.config;
      log(`bundle: version ${version.number} of ${version.bundle}: the handoff files fail the checks, so the handoff runs get the handoff files of version ${good.number} of ${version.bundle}: ${checked.errors.join("; ")}`);
    } else {
      config = checked.config;
      if (!good || version.number >= good.number) lastGood.set(version.bundle, { config, number: version.number });
    }
    cache.set(version.id, config);
    // A Map keeps the order of the inserts: the first key is the oldest.
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
    return { config };
  }

  return { forVersion };
}

export type HandoffConfigs = ReturnType<typeof createHandoffConfigs>;
