import { setTimeout as sleepFor } from "node:timers/promises";
import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { Id, type Client, RELEASE_TEST_BRANCH, type ReplyRoundStatus, type RunStatus, type Watch } from "@watchtower/contract";
import { z } from "zod";
import type { GitHubPort } from "./github.ts";
import { isTestPrUrl, prOf } from "./pr-url.ts";

// The test tools of a check run (ADR 0027). They write only to the test PR, the open PR of RELEASE_TEST_BRANCH that the
// runner found or opened for the turn (test-pr.ts), and its watch: the newest open watch with an issue whose PR is the
// test PR. The runner writes with its own token, and the agent gets none.
export type TestToolContext = {
  client: Client;
  // The number of the test PR in WATCHTOWER_REPO: the open PR of RELEASE_TEST_BRANCH at the start of the turn.
  pr: number;
  // The owner/repo of the origin of WATCHTOWER_REPO in lower case. The PR of the test watch must be in it, by the
  // current name of its repo.
  repo: string;
  github: GitHubPort;
  // The checkout where gh runs.
  cwd: string;
  // The time between two reads of test_wait.
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
};

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition["handler"]>>;
type Call = <S extends z.ZodType>(
  schema: S,
  input: unknown,
  send: (input: z.output<S>) => Promise<unknown>,
) => Promise<CallToolResult>;

export const TEST_START_RUN = "test_start_run";
export const TEST_POST = "test_post";
export const TEST_SEND_REPLIES = "test_send_replies";
export const TEST_WAIT = "test_wait";
export const TEST_TOOLS = [TEST_START_RUN, TEST_POST, TEST_SEND_REPLIES, TEST_WAIT] as const;

// test_wait waits this long when the agent gives no timeoutMin, and never longer than TEST_WAIT_MAX_MIN.
export const TEST_WAIT_DEFAULT_MIN = 60;
export const TEST_WAIT_MAX_MIN = 120;
export const TEST_POLL_MS = 10_000;

// The statuses of a run that has ended.
const ENDED: readonly RunStatus[] = ["done", "failed"];
// A waiting run waits for an answer of the user, and does not end on its own: test_wait returns at once. An interrupted
// run is not here: its wakeup resumes it.
const WAITS_FOR_USER: readonly RunStatus[] = ["waiting"];

// The status that gh api prints when GitHub refuses a request, such as "gh: Validation Failed (HTTP 422)". A 5xx
// status is not here: GitHub can store the post and still give it. The match is on the first line of the stderr of gh
// only. When gh prints no stderr, the error holds the command line, and with it the body of the post.
const REFUSED = /^gh api failed: gh: [^\n]*\(HTTP 4\d\d\)/;

const PrNumber = z.number().int().positive();

const StartRun = z.object({ pr: PrNumber, kind: z.enum(["handoff", "answer"]) });
const Post = z
  .object({
    pr: PrNumber,
    body: z.string().trim().min(1),
    path: z.string().trim().min(1).optional(),
    line: z.number().int().positive().optional(),
  })
  .refine((p) => (p.path === undefined) === (p.line === undefined), {
    message: "give path and line for a review thread, or neither for a PR comment",
    path: ["line"],
  });
const SendReplies = z.object({ roundId: Id });
const Wait = z
  .object({
    runId: Id.optional(),
    roundId: Id.optional(),
    timeoutMin: z.number().positive().max(TEST_WAIT_MAX_MIN).optional(),
  })
  .refine((w) => (w.runId === undefined) !== (w.roundId === undefined), {
    message: "give a runId or a roundId, not both",
    path: ["runId"],
  });

// A wait that stops at once on an abort of the turn.
const abortableSleep = (ms: number, signal?: AbortSignal) => sleepFor(ms, undefined, { signal });

export function createTestTools(
  { client, pr, repo, github, cwd, pollMs = TEST_POLL_MS, now = Date.now, sleep = abortableSleep }: TestToolContext,
  call: Call,
): SdkMcpToolDefinition<any>[] {
  const nothing = "Nothing is written. A check that needs it is needs-user.";

  // The gate of the pr of a tool: only the test PR.
  const requireTestPr = (given: number) => {
    if (given !== pr) throw new Error(`PR #${given} is not the test PR. The test tools write only to the test PR #${pr} and its watch. ${nothing}`);
  };

  // The test watch: the newest open watch with an issue whose PR is the test PR. A handoff and an answer run need a
  // watch with an issue (the api gives 400 else), and test_post, test_send_replies and test_wait use the same watch.
  // A URL with the name of the target comes first. Else a URL with the test PR number and another name gets one
  // repoInfo read: an open watch keeps the name of its repo at the open (ADR 0024), so an old name of the target is the
  // test PR. A repo that gives 404 is not the target. Another failed read throws.
  async function testWatch(): Promise<Watch & { prUrl: string }> {
    const candidates = (await client.watches.list()).filter((w) => w.doneAt === null && w.issue !== null && isTestPrUrl(w.prUrl, pr, null));
    const exact = candidates.find((w) => isTestPrUrl(w.prUrl, pr, repo));
    if (exact) return exact as Watch & { prUrl: string };
    for (const w of candidates) {
      const info = await github.repoInfo({ cwd, repo: prOf(w.prUrl!).repo });
      if (info?.fullName === repo) return w as Watch & { prUrl: string };
    }
    throw new Error(`No open watch with an issue has the test PR #${pr}. ${nothing}`);
  }

  // The gate of each tool that writes: the test watch, and the test PR open on GitHub as the open PR of
  // RELEASE_TEST_BRANCH. Gives the head of the PR.
  async function openTestWatch(): Promise<{ watch: Watch & { prUrl: string }; head: string }> {
    const watch = await testWatch();
    const open = await github.findOpenPr({ cwd, branch: RELEASE_TEST_BRANCH });
    if (!open || prOf(open.url).pr !== pr) {
      throw new Error(`The test PR #${pr} is not the open PR of the branch ${RELEASE_TEST_BRANCH}. ${nothing}`);
    }
    const { head, state } = await github.prHead({ cwd, url: watch.prUrl });
    if (state !== "OPEN") throw new Error(`The test PR #${pr} is ${state.toLowerCase()}, not open. ${nothing}`);
    return { watch, head };
  }

  async function requireRoundOf(watch: Watch, roundId: string) {
    const round = (await client.watches.replyRounds(watch.id)).find((r) => r.id === roundId);
    if (!round) throw new Error(`The reply round ${roundId} is not a round of the test watch of PR #${pr}. ${nothing}`);
    return round;
  }

  return [
    tool(
      TEST_START_RUN,
      `Start a handoff or an answer run on the test watch, as the Hand off or the Answer review button does. pr must be the test PR #${pr}. The api refuses it while the test watch has an active run (queued, running, waiting or interrupted), or while the issue of the test watch has an active run on another watch. Gives the runId for test_wait.`,
      StartRun.shape,
      (args) =>
        call(StartRun, args, async ({ pr: given, kind }) => {
          requireTestPr(given);
          const { watch } = await openTestWatch();
          const run = await client.runs.create({ watchId: watch.id, kind });
          return { runId: run.id };
        }),
    ),
    tool(
      TEST_POST,
      `Post on the test PR #${pr} with the token of the runner. With path and line: a review thread on that line of the file at the current PR head. The line must be an added or unchanged line in the PR diff, else GitHub refuses it. Without them: a PR comment. Gives the URL.`,
      { pr: PrNumber, body: z.string(), path: z.string().optional(), line: z.number().int().positive().optional() },
      (args) =>
        call(Post, args, async ({ pr: given, body, path, line }) => {
          requireTestPr(given);
          const { watch, head } = await openTestWatch();
          try {
            const url =
              path !== undefined && line !== undefined
                ? await github.reviewComment({ cwd, url: watch.prUrl, commitId: head, path, line, body })
                : await github.commentPr({ cwd, url: watch.prUrl, body });
            return { url };
          } catch (err) {
            const text = err instanceof Error ? err.message : String(err);
            // GitHub refused the post with a 4xx status: nothing is written. Another failure, such as a timeout or a
            // network error, can come after GitHub stored the post: the error says so.
            const after = REFUSED.test(text)
              ? `GitHub refused the post. ${nothing}`
              : "The post may already be on the PR: read the PR before a retry.";
            throw new Error(`The post to the test PR #${pr} failed: ${text}. ${after}`);
          }
        }),
    ),
    tool(
      TEST_SEND_REPLIES,
      "Send a reply round of the test watch, as Send on the watch page does: the runner pushes the fix commits and posts the replies. Gives the round in sending. Wait for the end with test_wait.",
      SendReplies.shape,
      (args) =>
        call(SendReplies, args, async ({ roundId }) => {
          const { watch } = await openTestWatch();
          await requireRoundOf(watch, roundId);
          const round = await client.replyRounds.send(roundId);
          return { roundId: round.id, status: round.status };
        }),
    ),
    tool(
      TEST_WAIT,
      `Wait for a run or a reply round of the test watch: give runId or roundId. Returns when the run ends (done or failed), or when the round leaves sending. A run in waiting waits for the user and does not end on its own: test_wait returns at once with status waiting, and the check is needs-user. After timeoutMin minutes (default ${TEST_WAIT_DEFAULT_MIN}, at most ${TEST_WAIT_MAX_MIN}), returns with timedOut true.`,
      { runId: Id.optional(), roundId: Id.optional(), timeoutMin: z.number().positive().max(TEST_WAIT_MAX_MIN).optional() },
      (args, extra) =>
        call(Wait, args, async ({ runId, roundId, timeoutMin = TEST_WAIT_DEFAULT_MIN }) => {
          const signal = (extra as { signal?: AbortSignal } | undefined)?.signal;
          const watch = await testWatch();
          const deadline = now() + timeoutMin * 60_000;
          const read = async (): Promise<{ status: RunStatus | ReplyRoundStatus; ended: boolean }> => {
            if (runId !== undefined) {
              const run = await client.runs.get(runId);
              if (run.watchId !== watch.id) throw new Error(`The run ${runId} is not a run of the test watch of PR #${pr}.`);
              return { status: run.status, ended: ENDED.includes(run.status) || WAITS_FOR_USER.includes(run.status) };
            }
            const round = await requireRoundOf(watch, roundId!);
            return { status: round.status, ended: round.status !== "sending" };
          };
          for (;;) {
            const { status, ended } = await read();
            if (ended) return { status, timedOut: false };
            if (now() >= deadline) return { status, timedOut: true };
            await sleep(Math.min(pollMs, Math.max(0, deadline - now())), signal);
          }
        }),
    ),
  ];
}
