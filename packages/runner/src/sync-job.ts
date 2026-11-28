import type { Client, Team } from "@watchtower/contract";
import type { LinearPort } from "./linear.ts";
import { periodic } from "./periodic.ts";
import { createSync } from "./sync.ts";

// The sync of the Linear issues with its resync, the Jev hints and the chat titles, in the background.
export function createSyncJob({
  client,
  team,
  linearTeam,
  project,
  linear,
  syncMs,
  hints,
  hintMs,
  titles,
  log,
}: {
  client: Client;
  // The team of the runner: the sync of its issues.
  team: Team;
  // linear_team of the settings of the team, at each sync. Without it, the Linear team whose key is the team key.
  linearTeam?: () => Team | null;
  // linear_project of the settings of the team, at each sync. Without it, the whole team.
  project?: () => string | null;
  linear: LinearPort;
  syncMs: number;
  // Without it, sightings and extractions get no hint.
  hints: { hint(signal: AbortSignal): Promise<void> } | undefined;
  // The least time between two rounds of hints, and between two rounds of titles.
  hintMs: number;
  // Without it, the chats get no summary title.
  titles?: { title(signal: AbortSignal): Promise<void> };
  log: (message: string) => void;
}) {
  // True after stop(). A sync does not start then.
  let stopped = false;
  const issueSync = createSync({ client, linear, team, ...(linearTeam ? { linearTeam } : {}), ...(project ? { project } : {}) });
  // The sync of the Linear issues. stop() aborts it, so that the sync does not wait for Linear. A run gives false
  // when the sync failed or the runner stopped, else true. It logs its own error.
  const sync = periodic({
    name: "sync",
    every: syncMs,
    run: (signal) =>
      issueSync.sync(signal).then(
        () => true,
        (err) => {
          if (!signal.aborted) log(`sync: ${err}`);
          return false;
        },
      ),
    log,
  });
  // A forced sync came during a sync in flight: one more sync starts after it, and this promise ends after that sync.
  let resync: Promise<boolean> | undefined;
  // Asks Jev about the open sightings and the unfiled extractions in the background, as the sync does.
  const hinting = hints && periodic({ name: "hints", every: hintMs, run: (signal) => hints.hint(signal), log });
  // Asks Claude for the summary titles of the pending chats in the background, on the period of the hints.
  const titling = titles && periodic({ name: "titles", every: hintMs, run: (signal) => titles.title(signal), log });

  // Starts a sync of the Linear issues in the background, so that a slow or failed Linear call does not stop the
  // wakeups and the runs. At most one sync at a time. force skips the wait of syncMs, for a change in Linear that the
  // store must get at once. A forced call during a sync in flight starts one more sync after it, as the sync in
  // flight can have read Linear before the change. The promise of a forced call ends after a sync that started after
  // the call. It gives false when that sync failed or the runner stopped, else true.
  function syncIssues(force = false): Promise<boolean> {
    if (stopped) return Promise.resolve(false);
    if (sync.active && force) {
      resync ??= sync.kick().then(() => {
        resync = undefined;
        return syncIssues(true);
      });
      return resync;
    }
    // undefined: the wait of syncMs skipped the sync.
    return sync.kick({ force }).then((ok) => ok ?? true);
  }

  return {
    syncIssues,
    // Starts a round of hints when hintMs has passed since the last one.
    hint: () => hinting?.kick(),
    // Starts a round of titles when hintMs has passed since the last one.
    title: () => titling?.kick(),
    // Aborts the sync, the hints and the titles, and waits for them.
    async stop(): Promise<void> {
      stopped = true;
      await Promise.all([sync.stop(), hinting?.stop(), titling?.stop()]);
    },
  };
}
