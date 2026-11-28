# 0021. The runner merges a PR that passes the merge rule

[ADR 0026](0026-the-runner-process-publishes-each-done-release-to-github-and-linear.md) adds the file of the publish check, `packages/runner/src/publish-check.ts`, to the default hold paths: it writes to GitHub and Linear with the tokens of the runner process.

[ADR 0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md) makes the merge check hold each PR of the branch `watchtower/release-checks`, the branch of the test PR, also when the rule gives merge. It adds the file of the test tools, `packages/runner/src/test-tools.ts`, the file of the test PR, `packages/runner/src/test-pr.ts`, and the file of the PR URL match of the gate, `packages/runner/src/pr-url.ts`, to the default hold paths: the test tools and the test PR file write to GitHub and to the live stack with the tokens of the runner process.

[ADR 0030](0030-a-search-session-reads-the-web-for-scoping-runs-and-chats.md) adds the file of the search session, `packages/runner/src/search.ts`, to the default hold paths: it holds the limits of the search session.

[ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md) moves `auto_merge` and `merge_hold_paths` to the runner settings of the team in the store, and adds the check files of the settings and of the bundles to the default hold paths. It gives the defaults of each team (Team row): `WT` gets the default hold paths, and another team gets only `.github/**` and `.devcontainer/**`.

Status: accepted
Date: 2026-10-31

## Context

A person merges each PR after review ([ADR 0009](0009-runner-handoff-runs.md),
[ADR 0012](0012-handoff-runs-and-chats-get-the-github-token.md)). A review round records the
findings on a PR, the answers, the verdicts of the reviewer and the head that the closed round
covers. GitHub records the checks of the PR head and whether the PR has conflicts. With this
data, a rule can decide whether a PR is ready to merge.

No runner tool merges a PR. A handoff run gets `GH_TOKEN`
([ADR 0012](0012-handoff-runs-and-chats-get-the-github-token.md)), and the push gate blocks
`gh pr merge` and each `gh api` call other than `GET`. The gate of
[ADR 0007](0007-runner-implementation-runs-commit-and-push.md) is not a sandbox.

## Decision

- The merge rule is one pure function, `mergeVerdict` in `packages/contract/src/merge.ts`. It
  takes the PR, its checks, its newest review round, the reviewer run of that round, the
  commits after the round with changes of their own, the paths that it touches, the count of
  the questions of the watch that wait and the config. It gives `merge`, `wait` or `hold`, and
  each reason that applies. It does no I/O and calls no model.
- A question of the watch waits while it is open, its run is not stopped and its watch is not
  done. An open question of a stopped run does not count.
- A hold reason wins over a wait reason. The rule gives `merge` only when no reason applies.
- The rule holds a PR that is not open, a draft, a PR with a base other than the default branch
  of the repo, and a PR that touches a hold path. It holds a PR that touches no files, and a PR
  with files that are not known. It holds a PR with no checks, a failed check or conflicts.
- The rule holds a PR after a push after the review: the round covers a head that is not the
  PR head, and a commit after that head has changes of its own. A commit has changes of its
  own when it is not a merge of the base, or when it is a merge whose tree is not the tree of
  a clean merge of its two parents. A clean merge of the base adds only code that is on the
  base, and the checks run again at the new head. So a head that differs from the round only
  by merges of the base does not hold. When the runner cannot read the commits after the
  round, the rule holds, with a reason that says so. Examples are a force push, and a PR of
  another repo than the checkout of the runner, by the current name of the repo. The rule holds
  on a blocking finding that is not accepted, and on an open non-blocking finding.
- The rule merges only after the reviewer run of the newest round (`reviewerRunId`) ended
  `done`, with no hand back ([ADR 0039](0039-a-handoff-run-hands-back-its-pr.md)). The round
  records the work of that run, and the run can close the round and then fail. The rule holds
  when the reviewer run failed, also after a stop by the user, and when it handed back the PR.
  It waits while the reviewer run is `queued`, `running`, `waiting` or `interrupted`. It holds
  when the reviewer run is a run of another watch, and when the reviewer run is not known.
- Only a run that the user did not stop can resume. A resume that ends the run `done` clears
  the hold on the next check. After a stop, a new round of a later handoff run clears the
  hold, or a person merges the PR.
- The rule waits on a pending check, on GitHub when it computes `mergeable`, on a PR with no
  review round, on a round that is not closed, and on a question of the watch that waits.
- The rule holds on a value of the PR or of `auto_merge` that is not known, and waits on a
  count of the questions that wait that is not known.
- The merge check of the runner process (`packages/runner/src/merge-check.ts`) gathers the input
  of the rule for each open watch with a PR that is not merged and no active run, and stores the
  verdict on the watch. It reads the reviewer run of the newest round from the api. A run of
  another watch holds the PR, with a reason that says so. A failed read logs one line and keeps
  the stored verdict, as a failed read of the PR or of the round does. It reads the commits
  after the round with git in its checkout. When git does not find them, or finds a commit with
  changes of its own, it fetches origin one time for each pair of heads and reads them again. It
  does not read them for a PR of another repo than its checkout, by the current name of the
  repo: that PR holds after a push after the review. A failed fetch or a failed read of git
  logs, and the PR holds. After a failed fetch, the next check fetches again. After a failed
  read of git, the next check reads git again. A closed PR gets a hold. It merges a PR when the
  rule gives `merge`, only at the head that it read. It uses its own GitHub token. A failed
  merge stores a hold with the error.
- A handoff run closes its round only at a head with no conflict against `origin/<base>`, the
  base of its PR: `close_review` fetches origin and checks the head first. A failed fetch or
  check logs one line, and the round closes.
- Agents never merge. No runner tool merges, and no run gets a merge tool.
- The runner settings of the team in the store set the rule
  ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md)). The runner reads them
  from the api, and a change applies to the next decision with no restart:
  - `auto_merge`: `never` or `rules`. The default is `never`. With `never`, the rule holds
    each PR that passes the other rows, with the reason "auto_merge is never".
  - `merge_hold_paths`: the globs of the paths that a person merges. The default is the
    `merge_hold_paths` of `defaultTeamSettings(team)` in `packages/contract/src/settings.ts`
    ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md), Team row): for `WT`,
    the default hold paths (Hold paths row); for another team, `.github/**` and `.devcontainer/**`.
- A change to the rows of the rule needs a change to this ADR.

Rejected: a merge tool for the agent of a handoff run. The decision then comes from a model,
and the agent can merge a PR that the rule holds.

Rejected: a model call in the rule. The verdict must be the same for the same data, and a unit
test must cover each row.

## Consequences

- A PR that changes a ground rule, the CI, the devcontainer, the settings load of the runner
  (`packages/runner/src/config.ts`), a migration, the merge rule, the merge check or the push
  gate still goes to a person while the `merge_hold_paths` of the team has a glob that matches
  the path. A save of the `WT` settings with `auto_merge: rules` that drops a default hold path
  gets 400 ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md), Hold paths). The
  api does not check the list of another team.
- The default hold paths of `WT` are paths of the watchtower repo. Another team gets only
  `.github/**` and `.devcontainer/**` by default
  ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md), Team row). It adds the
  paths of its target repo to `merge_hold_paths` in its settings: the list of the team replaces
  the default list.
- With the default `auto_merge: never`, a person merges each PR, as before this ADR.
- The watch page shows the verdict and its reasons, so a hold goes to the user.
- The merged-PR check of [ADR 0016](0016-the-merge-of-a-pr-files-the-leftover-extractions.md)
  applies to a merge by the runner, as to a merge by a person.

## Related

- ADRs: [0007](0007-runner-implementation-runs-commit-and-push.md),
  [0009](0009-runner-handoff-runs.md), [0012](0012-handoff-runs-and-chats-get-the-github-token.md),
  [0039](0039-a-handoff-run-hands-back-its-pr.md).
