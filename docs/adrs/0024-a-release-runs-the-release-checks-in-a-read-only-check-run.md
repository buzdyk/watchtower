# 0024. A release runs the release checks in a read-only check run

Status: superseded by [0043](0043-watch-tower-has-no-release-checks.md)
Date: 2026-11-01

[ADR 0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md) gives a check run test tools that write to one test PR, when `release_check_writes` is on. This permits a write that this ADR rejects: a handoff run, a review thread or a reply round. The writes go only to the test PR and its watch. To set up the test PR, the runner also pushes the branch `watchtower/release-checks`, opens its PR, and makes its Linear issue and its watch.

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) gives each team its own runner, and each runner records the release checks and starts the check runs of its team. A release of a project puts nothing on a live stack: its check run takes the release SHA as the SHA of `main` in the repo, and `live_get` reads the api of Watch Tower, not a stack of the project. A check of a project that needs the host ends `needs-user` with the steps. The team of the runner replaces the compare of the two origins in the Decision: each run that is not a chat, an ops run or a check run has `record_check`, also when the runner cannot read an origin. The `other-repo` drop compares the PR with the origin of `WATCHTOWER_REPO` in place of the origin of the cli checkout. When the runner cannot read that origin, the poll drops no check of another repo.

## Context

An agent finds checks that it can do only after the change is on `main` and on the live stack. It
records each of them as an ask, and the asks of the user pile up.

[ADR 0023](0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md) records each
release with its SHA and the PRs that it brings. `PUT /runs/:id/release` with `done` is the step
that makes a release live.

## Decision

An agent records a check that needs `main` with `record_check({ title, body })`: what to check, and
what shows that it passed. Each run in the repo of Watch Tower has the tool, except a chat, an ops
run and a check run. The check is `waiting` on the watch of the run, and the run goes on. The agent
does not record an ask for it.

Only a release of Watch Tower runs a check. The runner compares two repos, each the GitHub
owner/repo of an origin in lower case: the repo of Watch Tower is the origin of the cli checkout,
and the target repo is the origin of `WATCHTOWER_REPO`. At its start, the runner asks GitHub for the
current name of each origin (`gh repo view`). After a move or a rename of a repo, an origin with the
old name still works, and the PR URLs have the new name. When the two are not the same, for example
on a product repo, the run has no `record_check`, and its prompt tells the agent to call
`record_ask` for a check that needs `main`. When the runner cannot read an origin, or GitHub cannot
give its name, no run has `record_check`, and the runner logs one line with the reason.

The `checks` table of the api holds the checks. A check has a status:

| Status       | Meaning                                                              |
| ------------ | -------------------------------------------------------------------- |
| `waiting`    | No `done` release started the check yet.                             |
| `running`    | A check run of a release has the check.                              |
| `passed`     | The check run saw that the check passed. Nothing goes to the user.   |
| `failed`     | The check run saw that the check failed.                             |
| `needs-user` | Only the user can do the check, or the check run gave no result.     |
| `dropped`    | No release can bring the PR. The `resultBody` of the check says why. |

The write of `PUT /runs/:id/release` with `done` also starts the checks. Each `waiting` check whose
watch has a PR in the release becomes `running`. One new watch without an issue gets one queued run
of the kind `check` for all of them. When no check matches, the release makes no watch and no run.
A check whose PR is not in the release stays `waiting` for a later release.

A release also starts a `waiting` check when the PR of its watch merged before the release started.
A stacked PR merges into the branch of its base PR, so no release lists it.
The PR of the check and the PRs of the release must be in the same repo, with no case in the owner
and the repo.
A release with no PRs has no repo, so it starts no check. A merged check waits for the next release with a PR.

Only the api makes a check run. `StartKind` has no `check`. A check watch takes no other run and
no issue. The runner claims the check run as each run that is not an ops run.

The agent of a check run reads and does not write:

- It works in the primary checkout of the runner, on `main`. The checkout can be behind the
  release SHA, so the agent gets the live facts with `live_get`. The prompt gives the release SHA,
  and each check with its ID, its body and the PR of its watch.
- It has `Read`, `Glob` and `Grep`, and no `Bash`, `Edit`, `Write`, `NotebookEdit` or `Agent`.
- Its `watchtower` tools are `record_check_result`, `live_get`, `record_extraction`, `record_ask`
  and `ask_question`. `live_get({ path })` sends a GET to the api of the runner, which is the live
  api. It refuses `/events`, and it stops after 10 s.
- It has the Linear read tools of the proxy, as a scoping run.
- It gets no token: no `GH_TOKEN`, no `LINEAR_TOKEN`.

`record_check_result({ checkId, result, body, url?, urlLabel? })` records one result for each check:

- `passed`: the check is `passed`.
- `failed`: the check is `failed`. The api records an extraction on the check watch with the
  check, its PR, the release SHA and what the agent saw.
- `needs-user`: the check is `needs-user`. The api records an ask on the check watch with the
  steps of the agent, the check, its PR and the release SHA. The ask gets `url` and `urlLabel`,
  the page of the action and its label, as in `record_ask`. Use it for a check that needs a write.

The same result again from the check run gets the stored check. A different second result gives 409. When the check run ends, each of its checks that is still
`running` becomes `needs-user` with an ask that says that the run gave no result. The end of a
check run then closes the check watch as the end of an ops run closes its watch: an unfiled
extraction keeps it open. The last file or drop of an extraction of the watch tries the close again.

Mark done of a watch with no PR drops its `waiting` checks. A watch with a PR keeps them: the merge
poll of the runner can be late.

The merged-PR poll of the runner also reads `GET /checks/waiting`: each watch with a PR and at least
one `waiting` check, open or done. For each of them:

| Case                                                       | Result                                                         |
| ---------------------------------------------------------- | -------------------------------------------------------------- |
| The PR is in another repo than Watch Tower, and the runner can read the origin of its cli checkout | Drop with `other-repo`. The runner reads GitHub only for a URL that does not have the name of the target repo: one read of the repo gives its current name. When the runner cannot read that origin, the poll does not drop the check for its repo, and the rows below apply. |
| A done watch, and its PR is `CLOSED`                       | Drop with `closed`.                                            |
| An open watch, and its PR is `CLOSED`                      | Nothing: the user can reopen the PR.                           |
| A done watch, and its PR merged into the base, or a stacked PR whose chain landed | `POST /watches/:id/merged` sets `prMergedAt`. The watch stays done. |
| A done watch, and its PR is `OPEN`                         | Nothing. No retarget.                                          |

`POST /watches/:id/checks/drop { prUrl, reason }` drops the `waiting` checks of the watch, with the
reason in their `resultBody`. When `prUrl` is not the PR of the watch in the same repo, it writes
nothing. It drops for `closed` only on a done watch. The poll gives `prMergedAt` to a stacked PR that
lands after Mark done, and the next release starts its checks.

The base of a PR in the target repo of the runner is `WATCHTOWER_PR_BASE`. The base of a PR in another
repo, such as the repo of Watch Tower when the runner targets a product repo, is the default branch of
that repo. Both polls, of the open watches and of the watches with waiting checks, use this base and
read the chain of a stacked PR in the repo of the PR (WT-662).

For a done watch whose PR URL has an old name of the target repo, the poll of the waiting checks writes
the URL with the current name, in the case that GitHub gives. The poll compares the names in lower case,
so a URL with the current name in another case keeps its URL. A later release then lists that URL and
starts its checks. An open watch keeps its URL, because its review rounds have that name. After its
merge the watch is done, and the next poll writes its URL. When GitHub gives 404 for the repo of the
URL, the repo is not the target, and the poll drops with `other-repo`. When another read of the current
name fails, the poll drops nothing and writes no URL, and the next poll reads again (WT-691).

Rejected:

- A check as an ask: the asks pile up, and the user does checks that an agent can do.
- Writes in a check run, such as a reply round or a handoff run on a test PR: a check run on the
  live stack must not change it.
- A check run in a worktree at the release SHA: the primary checkout is on `main`, and a check
  reads the live stack more than the code.
- A start of the check run by the supervisor: the supervisor runs only the ops runs (ADR 0017).
- A `waiting` check of a PR in another repo: no release of Watch Tower brings it, so it waits
  forever. A release of a product repo is a different change.
- A drop of the checks of an open watch whose PR closed: the user can reopen the PR, and Mark done
  keeps its rule.

## Consequences

- A passed check needs nothing from the user. A failed check is an extraction, and a check that
  needs the user is an ask, both on the check watch.
- The watch page shows the checks of the watch, and the check watch shows the checks of its run.
- The asks that are open now stay asks. Nothing converts them.
- A new kind of check that writes needs a new ADR.

## Related

- ADRs: [0011](0011-chats-run-in-the-primary-checkout.md),
  [0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md),
  [0019](0019-chats-are-read-only.md),
  [0023](0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md).
- Issues: WT-631, WT-630, WT-656.
