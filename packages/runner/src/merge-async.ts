// The merge of a PR of a GitHub stack (WT-1177). GitHub refuses gh pr merge (GraphQL mergePullRequest) and the REST
// PUT .../merge for a PR of a stack: only the asynchronous merge REST API merges it. That merge also merges each open
// PR below it in the stack, so the runner sends it only when each PR below is merged: a PR below merges first, by its
// own verdict (ADR 0021). .claude/skills/oversee/merge.sh follows the same table for the overseer.

import { prOf } from "./pr-url.ts";
import type { ExecFn } from "./worktree.ts";

// GitHub refused the merge: the head of the PR is not the head that the merge rule read.
export class HeadMovedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HeadMovedError";
  }
}

// The async merge did not end in the time limit of the poll, or the runner does not know its result: a failed read,
// a PUT with no HTTP response or with a 5xx, or a pending merge with no uuid. The merge can still end, so this is no hold: the next
// check sends the PUT again, and a 409 gives the uuid of the pending merge.
export class MergePendingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MergePendingError";
  }
}

// The runner sent no merge, and a later check at the same head can pass: a PR below in the stack is not merged, or the
// read of the stack failed. The merge check holds the PR, and calls mergePr again on each check.
export class MergeRetryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MergeRetryError";
  }
}

// The time between two reads of the result, and the time after which the poll stops. A direct merge ended in 1.5 s
// to 3 s in the tests of renovate #46669.
export const MERGE_POLL_INTERVAL_MS = 2_000;
export const MERGE_POLL_LIMIT_MS = 60_000;

// One call of gh api with the arguments. ok: gh ended with 0. stdout: the body of the response, also of a response
// that is not 2xx. error: what gh printed on stderr, with the HTTP status when gh got a response.
export type GhApi = (args: string[]) => Promise<{ ok: boolean; stdout: string; error: string }>;

// gh api through exec. gh prints the body of a response that is not 2xx on stdout, and the HTTP status on stderr.
export function ghApi(exec: ExecFn, options: Parameters<ExecFn>[2]): GhApi {
  return async (args) => {
    try {
      return { ok: true, stdout: (await exec("gh", ["api", ...args], options)).stdout, error: "" };
    } catch (err) {
      const { stdout, stderr } = err as { stdout?: string; stderr?: string };
      return { ok: false, stdout: stdout ?? "", error: stderr?.trim() || (err instanceof Error ? err.message : String(err)) };
    }
  };
}

// The HTTP status in what gh printed on stderr for a response that is not 2xx.
const HTTP_STATUS = /\bHTTP \d{3}\b/;
const HTTP_409 = /\bHTTP 409\b/;
const HTTP_5XX = /\bHTTP 5\d{2}\b/;

type MergeResult = { status: unknown; uuid: unknown; expected: unknown; message: string | null };

function resultOf(stdout: string): MergeResult {
  let body: unknown;
  try {
    body = JSON.parse(stdout);
  } catch {
    body = null;
  }
  const { status, details } = (body && typeof body === "object" ? body : {}) as { status?: unknown; details?: unknown };
  const d = (details && typeof details === "object" ? details : {}) as { uuid?: unknown; expected_head_sha?: unknown; message?: unknown };
  return { status, uuid: d.uuid, expected: d.expected_head_sha, message: typeof d.message === "string" && d.message ? d.message : null };
}

// The filters of the two reads. gh prints an empty line for a null result, so tojson makes the stack of a plain PR the
// text null. The second filter keeps an item with no merged_at apart from an item with a null merged_at.
const STACK_FILTER = ".stack | tojson";
const STACK_PRS_FILTER = '[.pull_requests[] | {number} + (if has("merged_at") then {merged_at} else {} end)]';

// The PR below that is not merged, or null when each PR below is merged. Throws when the read fails (MergeRetryError)
// or the shape is not known: the caller sends no merge.
async function openBelow(api: GhApi, repo: string, number: number, stack: unknown): Promise<number | null> {
  const { number: stackNumber, position } = (stack && typeof stack === "object" ? stack : {}) as { number?: unknown; position?: unknown };
  if (!Number.isInteger(stackNumber) || !Number.isInteger(position) || (position as number) < 1) {
    throw new Error(`GitHub gave the stack ${JSON.stringify(stack)} for PR #${number}: the runner does not know this shape`);
  }
  const read = await api([`repos/${repo}/stacks/${stackNumber}`, "--jq", STACK_PRS_FILTER]);
  if (!read.ok) throw new MergeRetryError(`the runner cannot read the stack ${stackNumber} of PR #${number}: ${read.error}`);
  let prs: unknown;
  try {
    prs = JSON.parse(read.stdout);
  } catch {
    prs = null;
  }
  const list = Array.isArray(prs) ? (prs as Array<{ number?: unknown; merged_at?: unknown } | null>) : [];
  const known = list.every((p) => p !== null && Number.isInteger(p.number) && (p.merged_at === null || typeof p.merged_at === "string"));
  // The list goes from the bottom of the stack to its top, so the PR is at its position.
  if (!known || list[(position as number) - 1]?.number !== number) {
    throw new Error(`GitHub gave the pull requests ${read.stdout.trim()} for the stack ${stackNumber}, with PR #${number} at position ${position}: the runner does not know this shape`);
  }
  const open = list.slice(0, (position as number) - 1).find((p) => !p!.merged_at);
  return open ? (open.number as number) : null;
}

// Merges the PR through the async merge when it is in a stack, only while its head is headSha. False: the PR is in no
// stack, and the caller merges it with gh pr merge. True: merged. A refusal throws an Error with the reason. A PR below
// that is not merged, or a failed read of the stack, sends no PUT and throws MergeRetryError. A moved head throws
// HeadMovedError. A merge that is still pending after limit, or with a result that the runner does not know, throws
// MergePendingError. delay is the wait between two reads of the result. before runs directly before the PUT.
export async function mergeStacked({
  api,
  repo,
  number,
  headSha,
  delay,
  before,
  interval = MERGE_POLL_INTERVAL_MS,
  limit = MERGE_POLL_LIMIT_MS,
}: {
  api: GhApi;
  // owner/name of the repo of the PR, and the number of the PR.
  repo: string;
  number: number;
  headSha: string;
  delay: (ms: number) => Promise<void>;
  before?: (() => Promise<void>) | undefined;
  interval?: number;
  limit?: number;
}): Promise<boolean> {
  const pull = `repos/${repo}/pulls/${number}`;
  const read = await api([pull, "--jq", STACK_FILTER]);
  if (!read.ok) throw new MergeRetryError(`the runner cannot read the stack of PR #${number}: ${read.error}`);
  let stack: unknown;
  try {
    stack = JSON.parse(read.stdout);
  } catch {
    throw new Error(`GitHub gave the stack ${JSON.stringify(read.stdout.trim())} for PR #${number}: the runner does not know this shape`);
  }
  if (stack === null) return false;
  const below = await openBelow(api, repo, number, stack);
  if (below !== null) {
    throw new MergeRetryError(`PR #${number} is in a stack above PR #${below}, which is not merged: the async merge also merges each open PR below`);
  }

  // The async merge failed, with the reason of GitHub. With a head that is not headSha, the reason is the moved head.
  const failed = async (reason: string): Promise<never> => {
    const head = await api([pull, "--jq", ".head.sha"]);
    if (head.ok && /^[0-9a-f]{40}$/.test(head.stdout.trim()) && head.stdout.trim() !== headSha) {
      throw new HeadMovedError(`the head of PR #${number} is not ${headSha}: ${reason}`);
    }
    throw new Error(`the async merge of PR #${number} failed: ${reason}`);
  };

  await before?.();
  const put = await api(["-X", "PUT", `${pull}/merge-async`, "-f", "merge_method=merge", "-f", "merge_action=direct_merge", "-f", `sha=${headSha}`]);
  let result = resultOf(put.stdout);
  // 202, or 409 with the pending merge of an earlier PUT. A 409 can have no status.
  const pending = typeof result.uuid === "string" && result.uuid && (result.status === "pending" || (!put.ok && HTTP_409.test(put.error)));
  if (pending) {
    const uuid = result.uuid as string;
    // The pending merge of a 409 can be for another head: its result is not the result of this merge.
    if (typeof result.expected === "string" && result.expected !== headSha) {
      return failed(`a pending async merge (${uuid}) is for the head ${result.expected}`);
    }
    result = { ...result, status: "pending" };
    for (let waited = 0; result.status === "pending"; waited += interval) {
      if (waited >= limit) throw new MergePendingError(`the async merge ${uuid} of PR #${number} is still pending after ${limit / 1000} s`);
      await delay(interval);
      const poll = await api([`${pull}/merge-async/${uuid}`]);
      if (!poll.ok) throw new MergePendingError(`the runner cannot read the async merge ${uuid} of PR #${number}: ${poll.error}`);
      result = resultOf(poll.stdout);
    }
  }
  if (result.status === "merged") return true;
  if (result.status === "enqueued") throw new Error(`the async merge put the PR in a merge queue: PR #${number} is not merged`);
  // What gh printed for the PUT, when the result is the body of a PUT that is not 2xx. Null for the result of a read.
  const error = pending || put.ok ? null : put.error;
  // A status of the body that the runner knows wins over what gh printed: the merge failed, with the reason of GitHub.
  if (result.status === "failed") return failed(result.message ?? error ?? 'GitHub gave the status "failed"');
  // GitHub can have the merge: a PUT with no HTTP response or with a 5xx, or a pending merge with no uuid to read its
  // result. gh prints "gh: HTTP 400" for a response with no top-level message, and "gh: <message> (HTTP 422)" for one
  // with it.
  const unknown = error !== null && (!HTTP_STATUS.test(error) || HTTP_5XX.test(error)) ? error : result.status === "pending" ? "GitHub gave the status pending with no uuid" : null;
  if (unknown !== null) throw new MergePendingError(`the runner does not know the result of the async merge of PR #${number}: ${unknown}`);
  return failed(result.message ?? error ?? `GitHub gave the status ${JSON.stringify(result.status)}`);
}

// What GitHub says when the head of the PR is not the head of --match-head-commit.
const HEAD_MOVED = /head branch was modified/i;

export type MergePrInput = { cwd: string; url: string; headSha: string; before?: (() => Promise<void>) | undefined };

// mergePr of the GitHub port. A PR of a stack merges through the async merge, and a PR in no stack through gh pr
// merge with a merge commit, only while its head is headSha. before runs directly before the merge call, and a throw
// of before stops the merge. timeout is the time limit of each gh api call. failed runs after a merge call that failed,
// not after a merge that is still pending or that the runner did not send.
export async function mergePr(
  { cwd, url, headSha, before }: MergePrInput,
  { exec, env, delay, timeout }: { exec: ExecFn; env: NodeJS.ProcessEnv; delay: (ms: number) => Promise<void>; timeout: number },
  failed: () => void,
): Promise<void> {
  const { repo, pr } = prOf(url);
  let sent = false;
  const start = async () => {
    await before?.();
    sent = true;
  };
  try {
    if (await mergeStacked({ api: ghApi(exec, { cwd, env, timeout }), repo, number: pr, headSha, delay, before: start })) return;
  } catch (err) {
    if (sent && !(err instanceof MergePendingError)) failed();
    throw err;
  }
  await start();
  try {
    await exec("gh", ["pr", "merge", url, "--merge", "--match-head-commit", headSha], { cwd, env });
  } catch (err) {
    failed();
    const stderr = (err as { stderr?: string }).stderr?.trim();
    const text = stderr || (err instanceof Error ? err.message : String(err));
    if (HEAD_MOVED.test(text)) throw new HeadMovedError(`the head of ${url} is not ${headSha}: ${text}`);
    throw new Error(`gh pr merge failed: ${text}`);
  }
}
