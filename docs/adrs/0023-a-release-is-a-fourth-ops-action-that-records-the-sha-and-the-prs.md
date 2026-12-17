# 0023. A release is a fourth ops action that records the SHA and the PRs

> [ADR 0043](0043-watch-tower-has-no-release-checks.md) removes the release checks and the test PR that this ADR names.

[ADR 0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md) adds the release checks: the write of a `done` release also starts a check run for the waiting checks of its PRs.

[ADR 0026](0026-the-runner-process-publishes-each-done-release-to-github-and-linear.md) publishes each `done` release: the runner process writes a GitHub release with the tag `release-<number>` and a Linear comment on each issue of the release, with its own tokens. No session gets a new token. The ops agent keeps its tools.

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) gives each team its own supervisor and its own releases, and changes the release of a project: it records the SHA of `origin/main` after `git fetch origin main`, does not merge or install, has no follow-up or drain, and does not read `op_health`. The previous SHA and the `number` come from the releases of the team only. At most one ops run is active for each team.

[ADR 0035](0035-pull-and-release-merge-origin-main-into-local-commits-and-push-main.md) changes the pull of a release for a checkout with commits that `origin/main` does not have: the release merges `origin/main` into them, pushes `main`, then runs `make install` and the follow-up. `op_execute` does not refuse such a checkout.

[ADR 0041](0041-a-release-resolves-a-conflict-of-local-commits-in-a-scratch-worktree.md) adds `op_resolve` to a release with a conflict. `op_resolve` runs the fast-forward, the push, `make install`, the drain and the follow-up. A release that `op_resolve` resolves replaces the failed step `MERGE_STEP` of `op_execute`. A release that ends with `op_resolve` `asked-stop` or `failed` has the failed step `op_resolve`.

[ADR 0041](0041-a-release-resolves-a-conflict-of-local-commits-in-a-scratch-worktree.md) adds a field to the row of a release: the failed test files of the test phase of `op_resolve`, each with its extraction.

WT-818 adds a drain to a release with a follow-up. The release drains with no question, as `runner` and `up` (see the note on [ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md)). The drain comes after the pull and `make install`, and before the follow-up. Stop on the drain line ends the release `failed` before the follow-up: the checkout keeps the pull, and the card of the release shows the button of the follow-up. A release whose rule names no follow-up has no drain. A restart of the supervisor during the drain ends the release `failed` with the failed step `op_execute`, as each restart after the start of `op_execute` does.

Status: accepted
Date: 2026-11-01

## Context

A merge to `main` does not put the code on the live stack in a known step. No record says which
SHA of `main` a step put on the live stack, or which PRs that SHA brought.

[ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md) gives the web
app three fixed ops actions: `runner`, `pull` and `up`. It says that a new action needs a new ADR.

## Decision

The web app has a Release button on the Ops page, in the Releases tab. The three other ops buttons
are in the Commands tab. The user starts each release with the Release button. The Release button
uses the same disable rules as the other ops buttons.

A release is the fourth ops action `release`. It runs as an ops run of ADR 0017, with the same
supervisor, tools, cwd and env. At most one ops run is active at a time.

| Action    | Command                                                                                        |
| --------- | ---------------------------------------------------------------------------------------------- |
| `release` | `git fetch origin main && git merge --ff-only origin/main && make install`, then the follow-up |

The follow-up is `make up` or `make runner`. It comes from the files that changed between the
previous SHA and HEAD after the pull, with the same rule as the follow-up of `pull`. When the
previous SHA is null, the follow-up is `make up`. When the rule names no follow-up, the release runs
no follow-up.

After the steps, `op_health` reads the health of the follow-up:

- after `make up`, the health of `up`: each compose service is running and healthy, or running
  with no healthcheck, and the api answers `GET /health`;
- after `make runner`, the health of `runner`: a new runner holds the runner lease, that is, a
  lease that has not expired, of a runner other than the runner before the steps;
- with no follow-up, the health of `up`.

A release is `done` only when each step exits 0 and the health is healthy.

For `release` only, ADR 0023 changes a rule of ADR 0017: an ops run does not start another
action. A release runs the command of its follow-up in its own run, and it names no follow-up.

A `done` release also clears the follow-up of each earlier `pull`. The follow-up of a release
comes from the files since the previous SHA, so it includes the files of each earlier pull. The
web app shows the follow-up of a pull only when no `done` release is newer than the pull. A
`failed` release does not clear it.

`op_execute` refuses `release`:

- when the checkout is not on `main`, has changes to tracked files, or has commits that
  `origin/main` does not have, as for `pull`;
- when the answer to the go-on question of a release that started before WT-997 is `stop`, as for
  `runner` and `up`.

The record of a release is a row in a `releases` table in the api. The row has:

- the run;
- the status: `running`, `done` or `failed`;
- the SHA of HEAD at `op_finish`, and the previous SHA;
- the failed step, null for a `done` release. For a `failed` release:
  - the step that did not exit 0;
  - `op_health` when each step exited 0 and the health is not healthy;
  - `op_finish` when each step exited 0, the health was healthy or not read, and the turn ended
    without `op_finish`;
  - `op_execute` when a restart of the supervisor lost the result of the steps;
  - null when `op_execute` did not run, and when the supervisor cannot tell whether `op_execute`
    ran;
  - null when the run ends `failed` with no report;
- the PRs;
- the commits with no PR;
- the PR list error: why the supervisor could not read the PR list, the line that the run summary
  has. Then the release has no PRs and no commits. It is null when the supervisor read the list,
  for the first release, and when the run ends with no report;
- the start time and the end time.

`POST /ops` with `release` writes the run and its release in one write. The previous SHA is the SHA
of the newest `done` release. It is null for the first release.

The PRs of a release are the merge commits `Merge pull request #N from …` on the main line from the
previous SHA to HEAD. The main line is the first-parent chain from HEAD down to the previous SHA. A
merge commit that is not a PR merge (the merge of a pull or a release) also brings the main line of its
second parent. The second parent of a PR merge does not count. Each PR has its number, its title and its
URL, and the issue of the watch that has its PR URL. The commits of the main line that no PR brought (a
direct commit, a squash commit) are the commits of the release, each with its SHA, its subject and its
URL. A merge commit that is not a PR merge is not in the commits. When the previous SHA is null, the
release has no PRs and no commits. When the supervisor cannot read the release of the run, the PRs
from git, or the current name of the repo of origin on GitHub, the release has no PRs and no commits,
and the report has the PR list error (`prsError`). A release with a report, a previous SHA, no PRs
and no error has no merged PR.
The supervisor reports the release to the api once, at `op_finish`, before it ends the run. A turn
that ends without `op_finish` also reports the release once, as `failed`. When the report fails, the
run does not end `done`. When the run of a release ends `failed` with no report, the api sets the
release to `failed` in the same write as the run. Its SHA and its failed step stay null.

A failed release stays where it stopped. The run is `failed`, and the release is `failed`. After
`op_finish`, the release has the failed step and the SHA of HEAD at `op_finish`. The checkout stays
as it is. Nothing rolls back. The user reads the failure in the watch of the run and starts the
next action.

Rejected:

- A new run kind: an ops run already has a watch, a timeline, questions, wakeups and the
  supervisor.
- A rollback: it needs a reset of the checkout, and ADR 0017 forbids a reset.
- A git tag or a GitHub release now: the ops agent has no GitHub tool and no `GH_TOKEN`, and a
  write to GitHub from the supervisor is a new kind of action.
- A Linear record now: the web app and WT-631 read the release record in the api.
- An automatic start at each merge, on a schedule or by the overseer: the user starts each
  release.

## Consequences

- The SHA of the newest `done` release is the last SHA that a release put on the live stack with
  a healthy check. After it, a `pull` or a failed release can move the checkout to a later SHA.
  The api and the web app reload that code at once, so they can run code that is later than the
  SHA of the newest `done` release.
- A failed release can leave the checkout at a SHA after the SHA of the newest `done` release. The
  next release takes its PRs and its follow-up from the SHA of the newest `done` release, so no PR
  and no follow-up goes missing.
- A release does not run `make supervisor`. When the previous SHA is null, or the files between
  the previous SHA and HEAD change the code of the supervisor (`packages/runner/src`,
  `packages/contract`, `packages/runner/package.json`, `packages/runner/tsconfig.json`,
  `tsconfig.base.json`, `pnpm-lock.yaml`, `scripts/supervisor-loop`), and `make install` exited 0, the summary says that
  the supervisor starts again on the new code after the run, as for a pull. After the report and the end of the run, the
  supervisor exits with 75, and the loop (`scripts/supervisor-loop`) starts it again
  ([ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md)). A release
  whose `make install` failed or did not run keeps the old supervisor until a pull or a release
  whose `make install` exits 0.
- A supervisor restart in the middle of a release resumes the run as for each ops run. After a
  restart that comes after `op_execute`, the result of the steps is lost, and the release ends
  `failed` with the failed step `op_execute`.
- No release stays `running` after its run ends. The report at `op_finish` or the write of the
  failed run ends it.
- A tag, a GitHub release and a Linear record of a release need a new ADR.

## Related

- ADRs: [0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md),
  [0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md).
- Issues: WT-630 (epic), WT-638 (ADR), WT-639 (api), WT-640 (supervisor), WT-641 (web), WT-631.
