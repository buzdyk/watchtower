import { ApiRequestError, type Client, type DevAfterScoping, type Run, SCOPED_STATUS, type Wakeup } from "@watchtower/contract";
import { brief, message } from "./errors.ts";
import type { GitHubPort } from "./github.ts";
import { LinearLastingError, type LinearPort } from "./linear.ts";
import { createPublishActions } from "./publish-actions.ts";
import { masked } from "./run-env.ts";
import { createSendReplies } from "./send-replies.ts";
import { waited } from "./waited.ts";

// The Linear status of the issue of a filed extraction, from the then of its file-extraction wakeup.
export function filingStatus(then: Wakeup["then"]): string {
  if (then === "scope") return "Scoping";
  if (then === "dev") return SCOPED_STATUS;
  return "Backlog";
}

// The wakeups that the runner works on with no agent turn: the filing of an extraction, the send of a reply round
// (ADR 0025), and the publish of a draft with the queue of the dev runs after it (ADR 0020). It also gives a chat turn
// of a scoping run the issues that a publish found changed.
export function createWakeupActions({
  client,
  linear,
  github,
  queuedGithub,
  env,
  fileGiveUpMs,
  devAfterScoping,
  liveWorktree,
  syncIssues,
  stopped,
  now,
  log,
}: {
  client: Client;
  linear: LinearPort;
  github: GitHubPort;
  // The GitHub port whose pushes wait in the queue of the fetches.
  queuedGithub: GitHubPort;
  env: NodeJS.ProcessEnv;
  fileGiveUpMs: number;
  // dev_after_scoping of the settings of the team, at each publish.
  devAfterScoping: () => DevAfterScoping;
  // The worktree of the run, made again when the sweep removed it.
  liveWorktree: (r: Run, worktree: string) => Promise<{ path: string; made: boolean }>;
  // A sync of the Linear issues. False when it failed or the runner stopped during it.
  syncIssues: (force?: boolean) => Promise<boolean>;
  // True after stop().
  stopped: () => boolean;
  now: () => number;
  log: (message: string) => void;
}) {
  // Wakeup ID to the filing of its extraction. One filing for each wakeup at a time.
  const filing = new Map<string, Promise<void>>();
  // Wakeup ID to the start of the give-up window of its filing: the first failed try, or the first failed try
  // after the clock stepped back.
  const fileFailures = new Map<string, number>();
  const sendReplies = createSendReplies({ client, github, queuedGithub, env, liveWorktree, log });
  const { publish, withChangedIssues } = createPublishActions({ client, linear, env, devAfterScoping, syncIssues, stopped, log });

  // Files the extraction to Linear: a new issue, with no model call. No run resumes. The issue is in
  // Backlog, in Scoping after Scope, or in SCOPED_STATUS after Dev. The link then starts the watch.
  async function fileExtraction(wakeup: Wakeup): Promise<void> {
    const extraction = await client.extractions.get(wakeup.refId);
    // A filed extraction: the runner stopped after the link and before the ack.
    if (extraction.status === "unfiled") {
      // The issue gets the id of the extraction. A retry after Linear created the issue gets the
      // same issue, not a second one.
      const key = await linear.createIssue({
        id: extraction.id,
        team: extraction.team,
        title: extraction.title,
        description: extraction.body,
        status: filingStatus(wakeup.then),
      });
      await client.extractions.link(extraction.id, { issue: key });
    }
    await client.wakeups.ack(wakeup.id);
    fileFailures.delete(wakeup.id);
  }

  // The next poll tries again. When fileGiveUpMs has passed since the start of the window, or on a
  // lasting error, the API gets the error and ends the filing: the user can then file the extraction
  // again or drop it. When the report fails, the next poll tries the filing and the report again.
  async function fileFailed(wakeup: Wakeup, err: unknown): Promise<void> {
    log(`file extraction ${wakeup.refId}: ${err}`);
    const lasting = err instanceof LinearLastingError;
    const first = fileFailures.get(wakeup.id) ?? now();
    // A first failure in the future means that the clock stepped back. The window then starts again, so a
    // step back does not end the filing before fileGiveUpMs. A lasting error ends the filing at once.
    if (!lasting && now() < first) {
      fileFailures.set(wakeup.id, now());
      return;
    }
    fileFailures.set(wakeup.id, first);
    if (!lasting && !waited(now(), first, fileGiveUpMs)) return;
    // Linear can create the issue and then lose the response. A lasting error comes before Linear
    // creates the issue, so only the other errors need the lookup.
    if (!lasting && (await linkFound(wakeup))) return;
    try {
      await client.extractions.fail(wakeup.refId, { wakeupId: wakeup.id, error: brief(masked(message(err), env)) });
    } catch (e) {
      // 409: the filing of the wakeup ended, and no poll gives the wakeup again.
      if (e instanceof ApiRequestError && e.status === 409) fileFailures.delete(wakeup.id);
      throw e;
    }
    fileFailures.delete(wakeup.id);
  }

  // Before the filing fails, a last lookup finds the issue that Linear created with the id of the
  // extraction. The runner links it and acks the wakeup, so no issue stays in Linear without a link.
  // False when Linear has no such issue. A failed lookup also gives false: the filing then fails, as a
  // pending filing would try again for as long as Linear is down.
  async function linkFound(wakeup: Wakeup): Promise<boolean> {
    let key: string | null;
    try {
      key = await linear.findIssue(wakeup.refId);
    } catch (err) {
      log(`look up the issue of extraction ${wakeup.refId}: ${err}`);
      return false;
    }
    if (!key) return false;
    await client.extractions.link(wakeup.refId, { issue: key });
    await client.wakeups.ack(wakeup.id);
    fileFailures.delete(wakeup.id);
    return true;
  }

  // Starts the filing of the extraction of the wakeup, when no filing of the wakeup is in progress.
  function file(wakeup: Wakeup): void {
    if (filing.has(wakeup.id)) return;
    const task = fileExtraction(wakeup)
      .catch((err) => fileFailed(wakeup, err))
      .catch((err) => log(`report the failed filing of extraction ${wakeup.refId}: ${err}`))
      .finally(() => filing.delete(wakeup.id));
    filing.set(wakeup.id, task);
  }

  return {
    sendReplies,
    publish,
    withChangedIssues,
    file,
    // The API can end a filing and lose the response, so the runner does not know that it ended. A wakeup that is
    // not in ids, the IDs of the pending wakeups, and that has no filing in progress needs no failure time.
    prune(ids: Set<string>): void {
      for (const id of fileFailures.keys()) if (!ids.has(id) && !filing.has(id)) fileFailures.delete(id);
    },
    // The filings in progress.
    tasks: () => [...filing.values()],
  };
}
