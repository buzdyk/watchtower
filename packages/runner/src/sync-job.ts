import type { LinearCheck, Team } from "@watchtower/contract";
import { LinearWorkspaceError } from "./linear.ts";
import { periodic } from "./periodic.ts";
import { createSync } from "./sync.ts";
import type { RunnerContext } from "./context.ts";

// The sync of the Linear issues with its resync, the Jev hints and the chat titles, in the background.
export function createSyncJob(
  {
    client,
    // The sync of the issues of the team.
    team,
    linear,
    now,
    log,
  }: Pick<RunnerContext, "client" | "team" | "linear" | "now" | "log">,
  {
    linearTeam,
    project,
    syncMs,
    hints,
    hintMs,
    titles,
    mask = (text) => text,
  }: {
    // linear_team of the settings of the team, at each sync. Without it, the Linear team whose key is the team key.
    linearTeam?: () => Team | null;
    // linear_project of the settings of the team, at each sync. Without it, the whole team.
    project?: () => string | null;
    syncMs: number;
    // Without it, sightings and extractions get no hint.
    hints: { hint(signal: AbortSignal): Promise<void> } | undefined;
    // The least time between two rounds of hints, and between two rounds of titles.
    hintMs: number;
    // Without it, the chats get no summary title.
    titles?: { title(signal: AbortSignal): Promise<void> };
    // Masks the secrets in the error of a check of the Linear team.
    mask?: (text: string) => string;
  },
) {
  // True after stop(). A sync does not start then.
  let stopped = false;
  const issueSync = createSync({ client, linear, team, ...(linearTeam ? { linearTeam } : {}), ...(project ? { project } : {}) });
  // The last answer of Linear to the check of the team with LINEAR_TOKEN. Null before the first answer.
  let check: LinearCheck | null = null;
  // True after the line of a check with no answer, until the next answer: the line logs once.
  let noAnswerLogged = false;

  // Asks Linear for the Linear team (linear_team of the settings, else the team key) before a sync, and logs a change
  // of the answer in one line. When the sync runs, it gives linear_team as it read it (null: the team key), and the
  // sync uses that value, not a later read of the settings: the check and the sync use the same Linear team. The sync
  // runs when the token reads the team, or Linear gave no answer (a timeout, a 5xx, a rate limit). An answer that the
  // token cannot read the team, or a refused token, gives undefined: the sync does not read Linear then.
  async function checkTeam(signal: AbortSignal): Promise<{ linearTeam: Team | null } | undefined> {
    const setting = linearTeam?.() ?? null;
    const key = setting ?? team;
    let problem: LinearCheck["problem"];
    let error = "";
    try {
      problem = (await linear.readTeam(key, signal)) ? null : "team";
    } catch (err) {
      if (signal.aborted) return undefined;
      const text = mask(err instanceof Error ? err.message : String(err)).replace(/\.+$/, "");
      if (!(err instanceof LinearWorkspaceError)) {
        if (!noAnswerLogged) log(`linear: the check of the Linear team ${key} failed: ${text}. It runs again before the next sync.`);
        noAnswerLogged = true;
        return { linearTeam: setting };
      }
      problem = "token";
      error = text;
    }
    noAnswerLogged = false;
    if (check === null || check.key !== key || check.problem !== problem) {
      if (problem === null) log(`linear: LINEAR_TOKEN reads the Linear team ${key}.`);
      else if (problem === "team")
        log(`linear: LINEAR_TOKEN sees no Linear team ${key}: the team does not exist, or the token cannot read it. The runner syncs no issues.`);
      else log(`linear: Linear refuses LINEAR_TOKEN for the team ${key}: ${error}. The runner syncs no issues.`);
    }
    check = { key, problem, checkedAt: new Date(now()).toISOString() };
    return problem === null ? { linearTeam: setting } : undefined;
  }

  // The sync of the Linear issues, after the check of the team. stop() aborts it, so that the sync does not wait for
  // Linear. A run gives false when the check skipped the sync, the sync failed or the runner stopped, else true. It
  // logs its own error.
  const sync = periodic({
    name: "sync",
    every: syncMs,
    run: async (signal) => {
      const checked = await checkTeam(signal);
      if (!checked) return false;
      return issueSync.sync(signal, checked.linearTeam).then(
        () => true,
        (err) => {
          if (!signal.aborted) log(`sync: ${err}`);
          return false;
        },
      );
    },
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
    // The last answer of Linear to the check of the team, for the runner report. Null before the first answer.
    linear: (): LinearCheck | null => check,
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
