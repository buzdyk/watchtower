import { ApiRequestError, type Client, type DevAfterScoping, type Run, SCOPED_STATUS, type ScopingDraft, type Wakeup } from "@watchtower/contract";
import type { Outcome } from "./agent-turn.ts";
import { brief, message } from "./errors.ts";
import type { LinearPort } from "./linear.ts";
import { changedIssues, changedSection, epicMember, PublishError, publishDraft, publishedIssues, readEpic } from "./publish.ts";
import { masked } from "./run-env.ts";

// The publish of a draft with the queue of the dev runs after it (ADR 0020), and the changed issues that a publish
// found for the next chat turn of the scoping run.
export function createPublishActions({
  client,
  linear,
  env,
  devAfterScoping,
  syncIssues,
  stopped,
  log,
}: {
  client: Client;
  linear: LinearPort;
  env: NodeJS.ProcessEnv;
  // dev_after_scoping of the settings of the team, at each publish.
  devAfterScoping: () => DevAfterScoping;
  // A sync of the Linear issues. False when it failed or the runner stopped during it.
  syncIssues: (force?: boolean) => Promise<boolean>;
  // True after stop().
  stopped: () => boolean;
  log: (message: string) => void;
}) {
  // On success the run is done. A failed step or a drift is stored on the draft, and the run stays waiting.
  // When that report fails, the wakeup stays pending, and the next poll goes on from the step. When the API
  // completed the draft but the response of the ack did not come, the publish is done: the API acked the wakeup.
  async function publish(wakeup: Wakeup): Promise<Outcome> {
    let draft: ScopingDraft;
    try {
      draft = await publishDraft(client, linear, wakeup);
    } catch (err) {
      if (!(err instanceof PublishError)) {
        // The draft is gone: no publish can end the wakeup.
        if (err instanceof ApiRequestError && err.status === 404) await client.wakeups.ack(wakeup.id);
        throw err;
      }
      const error = brief(masked(err.message, env), "The publish failed with no error text.");
      log(`publish ${wakeup.refId}: ${err.step}${err.ref ? ` ${err.ref}` : ""}: ${error}`);
      const read = await client.drafts.get(wakeup.refId);
      if (err.step === "complete" && read.completedAt !== null) {
        log(`publish ${wakeup.refId}: the API completed the draft, so the publish is done`);
        return published(wakeup, read);
      }
      const failure = { step: err.step, ref: err.ref, error, changed: err.changed };
      await client.drafts.failPublish(wakeup.refId, { runId: read.runId, wakeupId: wakeup.id, failure });
      return "waiting";
    }
    return published(wakeup, draft);
  }

  // The end of a publish that completed the draft.
  async function published(wakeup: Wakeup, draft: ScopingDraft): Promise<Outcome> {
    // The store gets the moved issues at once, so the watch page shows Start dev run. A direct upsert of
    // the root would move the sync cursor past the issues that changed in Linear after the last sync.
    const synced = syncIssues(true);
    if (devAfterScoping() === "auto") await queueDevRuns(wakeup, draft, synced);
    return "done";
  }

  // Queues a dev run for each issue that the publish gave a spec and that Linear has in Todo (dev_after_scoping:
  // auto), in the order of publishedIssues with the Linear blockers of the children. The root goes in the watch of
  // the scoping run, a child in its open watch, else in a new watch. The queue waits for a sync of the moved issues,
  // as the API gates a dev run on its issue store. A failed sync, a sync that the check of the Linear team
  // skipped, a stop during the sync or a failed queue logs one line, and the publish stays done. The publish
  // queues once: a click on a completed draft gets 409.
  async function queueDevRuns(wakeup: Wakeup, draft: ScopingDraft, synced: Promise<boolean>): Promise<void> {
    const root = wakeup.refId;
    const issues = publishedIssues(draft);
    if (issues.length === 0) return;
    let keys: string[];
    let statuses: Map<string, string>;
    try {
      if (!(await synced)) {
        const why = stopped() ? "the runner stopped during the sync" : "the sync failed or the check of the Linear team skipped it";
        log(`queue no dev run after the publish of ${root}: ${why}. Start the dev runs by hand.`);
        return;
      }
      statuses = new Map((await readEpic(linear, root)).map((i) => [i.key, i.status]));
      // A Linear relation that the draft does not have also orders the queue, so that a blocker gets its run first.
      // Only an issue in Todo gets a run, so only its blockers can change the order of the runs.
      const todo = issues.length > 1 ? issues.filter((k) => statuses.get(k) === SCOPED_STATUS) : [];
      const blockers = new Map(
        await Promise.all(todo.map(async (k) => [k, (await linear.blockers(k)).map((b) => b.key)] as const)),
      );
      keys = publishedIssues(draft, blockers);
    } catch (err) {
      log(`queue the dev runs after the publish of ${root}: ${message(err)}`);
      return;
    }
    for (const key of keys) {
      try {
        const status = statuses.get(key);
        if (status !== SCOPED_STATUS) {
          log(`queue no dev run of ${key} after the publish of ${root}: it is ${status ?? "not in the epic"}`);
          continue;
        }
        let queued: Run;
        if (key === root) {
          const { watchId } = await client.runs.get(wakeup.runId);
          queued = await client.runs.create({ watchId: watchId!, kind: "dev" });
        } else {
          const open = (await client.watches.list({ issue: key })).find((w) => w.doneAt === null);
          queued = open
            ? await client.runs.create({ watchId: open.id, kind: "dev" })
            : (await client.watches.create({ issue: key, kind: "dev", startedBy: "watchtower" })).run;
        }
        log(`run ${queued.id}: queued a dev run of ${key} after the publish of ${root}`);
      } catch (err) {
        log(`queue a dev run of ${key} after the publish of ${root}: ${message(err)}`);
      }
    }
  }

  // A publish found issues that changed in Linear. The runner reads the epic again, opens the draft with the
  // new members, and gives the agent the changed issues before the message. Thus save_draft accepts a child
  // that came into the epic. The failure stays on the draft, and the publish stops on it. afterTurn clears
  // it. The runner calls afterTurn only after a turn with no error that was not stopped. When the read or
  // the open fails, the agent gets the message only.
  async function withChangedIssues(
    root: string,
    runId: string,
    prompt: string,
  ): Promise<{ prompt: string; afterTurn?: () => Promise<void> }> {
    try {
      const draft = await client.drafts.get(root).catch((err) => {
        if (err instanceof ApiRequestError && err.status === 404) return null;
        throw err;
      });
      const stored = draft?.publishFailure?.changed ?? [];
      if (!draft || draft.runId !== runId || stored.length === 0) return { prompt };
      const epic = await readEpic(linear, root);
      // The open below takes the new text of every member, so the agent gets every change since the read.
      const changed = [...new Set([...stored, ...changedIssues(draft, epic)])];
      const members = epic.map(epicMember);
      const keys = new Set(epic.map((i) => i.key));
      const left = changed.filter((key) => !keys.has(key));
      await client.drafts.open(root, { runId, members });
      return {
        prompt: [...changedSection(epic.filter((i) => changed.includes(i.key)), left), prompt].join("\n"),
        afterTurn: async () => {
          await client.drafts.readChanges(root, { runId }).catch((err) => log(`clear the changes of ${root}: ${err}`));
        },
      };
    } catch (err) {
      log(`read the changed issues of ${root}: ${err}`);
      return { prompt };
    }
  }

  return { publish, withChangedIssues };
}
