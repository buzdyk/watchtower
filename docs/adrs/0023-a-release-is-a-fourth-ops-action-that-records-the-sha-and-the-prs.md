# 0023. A release is a fourth ops action that records the SHA and the PRs

[ADR 0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md) adds the release checks: the write of a `done` release also starts a check run for the waiting checks of its PRs.

Status: accepted
Date: 2026-11-01

## Context

A merge to `main` does not put the code on the live stack in a known step. No record says which
SHA of `main` runs on the live stack, or which PRs it brings.

[ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md) gives the web
app three fixed ops actions: `runner`, `pull` and `up`. It says that a new action needs a new ADR.

## Decision

The web app has a Release button next to the three ops buttons. The user starts each release
with this button. The button uses the same disable rules as the other ops buttons.

A release is the fourth ops action `release`. It runs as an ops run of ADR 0017: the same
supervisor, the same tools, the same cwd and env, and at most one active ops run at a time.

| Action    | Command                                                                                                                                      |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `release` | `git fetch origin main && git merge --ff-only origin/main && make install`, then `make up` or `make runner` when the pull names it as the follow-up |

The follow-up comes from the files that the pull changed, with the same rule as the follow-up of
`pull`. When the pull names no follow-up, the release runs no follow-up. After the steps,
`op_health` reads the health. A release is `done` only when each step exits 0 and the health is
healthy.

`op_execute` refuses `release`:

- when the checkout is not on `main`, has changes to tracked files, or has commits that
  `origin/main` does not have, as for `pull`;
- while other runs are running, unless the user approved the action in an answer to a question
  of this ops run, as for `runner` and `up`.

The record of a release is a row in a `releases` table in the api. The row has the run, the
status (`running`, `done` or `failed`), the SHA of HEAD after the steps, the previous SHA, the
failed step, the PRs, the start time and the end time. `POST /ops` with `release` writes the run
and its release in one write. The previous SHA is the SHA of the newest `done` release. It is null
for the first release.

The PRs of a release are the merge commits `Merge pull request #N from …` in
`git log --first-parent <previous SHA>..HEAD`. Each PR has its number, its title and its URL, and
the issue of the watch that has its PR URL. When the previous SHA is null, the release has no PRs.
The supervisor reports the release to the api once, at `op_finish`.

A failed release stays where it stopped. The run is `failed`. The release is `failed` with the
failed step and the SHA of HEAD. The checkout stays as it is. Nothing rolls back. The user reads
the failure in the watch of the run and starts the next action.

Rejected:

- A new run kind: an ops run already has a watch, a timeline, questions, wakeups and the
  supervisor.
- A rollback: it needs a reset of the checkout, and ADR 0017 forbids a reset.
- A git tag or a GitHub release now: the supervisor has no GitHub token.
- A Linear record now: the release record in the api is sufficient for the web app and WT-631.
- An automatic start at each merge, on a schedule or by the overseer: the user starts each
  release.

## Consequences

- The `releases` table tells which SHA runs on the live stack: the SHA of the newest `done`
  release.
- A failed release leaves the checkout at a SHA that is possibly not the SHA of the newest `done`
  release. The next `done` release takes its PRs from the SHA of the newest `done` release, so no
  PR goes missing.
- A release that changes the runner or the contract does not change the supervisor. The summary
  says to run `make supervisor`, as for a pull.
- A supervisor restart in the middle of a release resumes the run as for each ops run.
- A tag, a GitHub release and a Linear record of a release need a new ADR.

## Related

- ADRs: [0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md),
  [0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md).
- Issues: WT-630 (epic), WT-638 (ADR), WT-639 (api), WT-640 (supervisor), WT-641 (web), WT-631.
