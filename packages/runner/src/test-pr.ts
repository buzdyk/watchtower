import { isClosed, RELEASE_TEST_BRANCH, type Team, type Watch } from "@watchtower/contract";
import type { GitHubPort } from "./github.ts";
import { ACTIVE } from "./order.ts";
import { LinearDeletedIdError, type LinearPort } from "./linear.ts";
import { isTestPrUrl, prOf } from "./pr-url.ts";
import { stableIssueId } from "./publish.ts";
import type { TeamClient } from "./team.ts";

// The test PR of the release checks (ADR 0027): the open PR of RELEASE_TEST_BRANCH in the target repo, with its open
// watch with an issue. The runner owns the branch. When the branch has no open PR, the runner pushes the branch with one
// commit of the marker file, opens the PR, makes the Linear issue of the test PR or reuses the open one, and starts
// its watch.

// The title of the Linear issue of the test PR. The runner reuses an open issue of the team with this title.
export const TEST_ISSUE_TITLE = "Release checks: the test PR";
// The file of the one commit of the branch, from the root of the target repo.
export const TEST_MARKER_PATH = ".watchtower/release-checks.md";

const MARKER = [
  "# The test PR of the release checks",
  "",
  `Watch Tower owns the branch \`${RELEASE_TEST_BRANCH}\` and its PR (ADR 0027). A check run writes to this PR through its`,
  "test tools: review threads, PR comments, handoff and answer runs. The runner never merges it. When the PR closes, the",
  "next check run opens a new one.",
  "",
].join("\n");

const PR_BODY = [
  `The test PR of the release checks (ADR 0027). Watch Tower owns the branch \`${RELEASE_TEST_BRANCH}\`.`,
  "",
  "Do not merge it: the merge check holds it. A check run writes to it through its test tools.",
].join("\n");

const ISSUE_DESCRIPTION = [
  `The issue of the test PR of the release checks (ADR 0027): the open PR of the branch \`${RELEASE_TEST_BRANCH}\`.`,
  "",
  "The runner made it, and starts its watch. The runs that a check run starts on the test PR write to this issue. Keep it open.",
].join("\n");

// The ids that the runner tries for a new issue of the test PR, as long as each gives a closed, archived or deleted
// issue.
const TEST_ISSUE_TRIES = 10;

// The Linear status of a new issue of the test PR: open, and not a status that starts a scoping or a dev run.
const ISSUE_STATUS = "In Review";

export type TestPr = { pr: number; repo: string };

// The test PR, or the error of the step that failed.
export type TestPrResult = TestPr | { error: string };

export function createTestPr({
  client,
  team,
  github,
  linear,
  root,
  prBase,
  target,
  fetchOrigin,
  now = Date.now,
  log,
}: {
  client: TeamClient;
  team: Team;
  // The port with its pushes in the queue of the fetches.
  github: GitHubPort;
  linear: LinearPort;
  // The primary checkout: gh and git run in it. The commit of the marker file changes no file and no branch of it.
  root: string;
  prBase: string;
  // The owner/repo of the origin of WATCHTOWER_REPO in lower case, or null when the runner cannot read it.
  target: () => string | null;
  fetchOrigin: (cwd: string) => Promise<void>;
  now?: () => number;
  log: (message: string) => void;
}) {
  // Runs the step, and gives its error with the name of the step.
  async function step<T>(name: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      throw new StepError(`${name} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // The open PR of the branch, or a new PR on a new commit of the marker file on origin/<prBase>. No PR of the branch
  // is open, so the push replaces the branch of an old test PR.
  async function openPr(): Promise<{ url: string; openedAt?: string }> {
    const open = await step(`the read of the open PR of ${RELEASE_TEST_BRANCH}`, () => github.findOpenPr({ cwd: root, branch: RELEASE_TEST_BRANCH }));
    if (open) return { url: open.url, openedAt: open.createdAt };
    await noActiveRun();
    await step("the fetch of origin", () => fetchOrigin(root));
    const sha = await step("the commit of the marker file", () =>
      github.commitFile({ cwd: root, base: `origin/${prBase}`, path: TEST_MARKER_PATH, content: MARKER, message: "The test PR of the release checks (ADR 0027)" }),
    );
    await step(`the push of ${RELEASE_TEST_BRANCH}`, () => github.pushHead({ cwd: root, branch: RELEASE_TEST_BRANCH, sha, force: true }));
    const { url } = await step("the open of the test PR", () =>
      github.openDraftPr({ cwd: root, branch: RELEASE_TEST_BRANCH, base: prBase, title: "Release checks: the test PR (do not merge)", body: PR_BODY }),
    );
    log(`test PR: the runner opened ${url} on ${RELEASE_TEST_BRANCH}`);
    return { url, openedAt: new Date(now()).toISOString() };
  }

  // The new test PR goes to the open watch of the test issue (startWatch). A run of that watch that is queued, running,
  // waiting or interrupted works on the old test PR, and the force push would replace its branch. So the runner opens
  // no new PR while the watch has such a run: the step fails, and names the run.
  async function noActiveRun(): Promise<void> {
    const issue = await openTestIssue();
    if (!issue) return;
    const watches = await step("the read of the watches of the issue", () => client.watches.list({ issue }));
    const open = watches.find((w) => w.doneAt === null);
    if (!open) return;
    const { runs } = await step("the read of the test watch", () => client.watches.get(open.id));
    const busy = runs.find((r) => ACTIVE.includes(r.status));
    if (busy) {
      throw new StepError(
        `the open of a new test PR waits: the run ${busy.id} of the test watch ${open.id} is ${busy.status}, and the push of ${RELEASE_TEST_BRANCH} would replace its branch. The runner opens the PR after the run ends`,
      );
    }
  }

  // The key of the open issue of the team with the title of the test PR in the store, the newest first, or null.
  async function openTestIssue(): Promise<string | null> {
    const issues = await step("the read of the issues", () => client.issues.list());
    const open = issues
      .filter((i) => i.team === team && i.title === TEST_ISSUE_TITLE && !isClosed(i))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    return open?.key ?? null;
  }

  // The open issue of the team with the title of the test PR in the store, the newest first, else a new issue. The id of
  // the new issue comes from the team, the branch, the PR and a try number: the store syncs Linear about each 60 s, so a
  // retry before the sync gets the issue that Linear made, not a second issue. createIssue gives back the issue with the
  // id also when it is closed, archived or deleted: a person can close the test issue while the PR stays open. Such an
  // issue takes no handoff run (claim), so the runner tries the id of the next try number. The tries of a retry give the
  // same ids, so a retry also skips the closed issues and gets the same new issue.
  async function testIssue(pr: number): Promise<string> {
    const open = await openTestIssue();
    if (open) return open;
    for (let n = 0; n < TEST_ISSUE_TRIES; n++) {
      const id = stableIssueId(`test-pr:${team}:${RELEASE_TEST_BRANCH}:${pr}${n ? `:${n}` : ""}`);
      const key = await step("the Linear issue of the test PR", async () => {
        try {
          return await linear.createIssue({ id, team, title: TEST_ISSUE_TITLE, description: ISSUE_DESCRIPTION, status: ISSUE_STATUS });
        } catch (err) {
          if (err instanceof LinearDeletedIdError) return null;
          throw err;
        }
      });
      if (key === null) {
        log(`test PR: the Linear issue with the id ${id} is deleted, so the runner makes another issue`);
        continue;
      }
      const issue = await step(`the Linear read of ${key}`, () => linear.getIssue(key));
      if (issue.archived || isClosed(issue)) {
        log(`test PR: the Linear issue ${key} is ${issue.archived ? "archived" : issue.status || "closed"}, so the runner makes another issue`);
        continue;
      }
      log(`test PR: the runner made the Linear issue ${key}`);
      return key;
    }
    throw new StepError(`the Linear issue of the test PR failed: the issues of ${TEST_ISSUE_TRIES} tries are closed, archived or deleted`);
  }

  // The open watch of the issue takes the PR. Else a new watch: its first run holds the branch of the test PR and
  // stops at once, so a handoff or an answer run of the watch works on the test PR, and no run is active.
  async function startWatch(issue: string, pr: { url: string; openedAt?: string }): Promise<void> {
    const watches = await step("the read of the watches of the issue", () => client.watches.list({ issue }));
    let watch: Watch | undefined = watches.find((w) => w.doneAt === null);
    if (!watch) {
      const started = await step("the start of the test watch", () =>
        client.watches.create({ issue, kind: "handoff", branch: RELEASE_TEST_BRANCH, stopFirstRun: true, startedBy: "watchtower" }),
      );
      watch = started.watch;
      log(`test PR: the runner started the watch ${watch.id} on ${issue}`);
    }
    const { id } = watch;
    await step("the write of the PR of the test watch", () => client.watches.setPr(id, { prUrl: pr.url, testPr: true, ...(pr.openedAt ? { openedAt: pr.openedAt } : {}) }));
  }

  // The test PR of the check run: found, or opened with its issue and its watch.
  async function ensure(): Promise<TestPrResult> {
    const repo = target();
    if (!repo) return { error: "the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO" };
    try {
      const pr = await openPr();
      const number = prOf(pr.url).pr;
      const watches = await step("the read of the watches", () => client.watches.list());
      const watched = watches.find((w) => w.doneAt === null && w.issue !== null && isTestPrUrl(w.prUrl, number, repo));
      if (!watched) await startWatch(await testIssue(number), pr);
      // A watch that held the test PR before the flag testPr (ADR 0027) gets it now: the api writes it also with the
      // same URL. The api writes only while the stored URL is still the URL that the runner read (expectedPrUrl), so a
      // PR that another call set after the read stays.
      else if (!watched.testPr) {
        const { id, prUrl } = watched;
        await step("the write of the flag testPr of the test watch", () => client.watches.setPr(id, { prUrl: prUrl!, testPr: true, expectedPrUrl: prUrl }));
      }
      return { pr: number, repo };
    } catch (err) {
      const error = err instanceof StepError ? err.message : `the setup of the test PR failed: ${String(err)}`;
      log(`test PR: ${error}`);
      return { error };
    }
  }

  return { ensure };
}

class StepError extends Error {}
