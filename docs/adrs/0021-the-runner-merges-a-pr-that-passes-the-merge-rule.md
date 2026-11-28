# 0021. The runner merges a PR that passes the merge rule

Status: accepted
Date: 2026-10-31

## Context

A person merges each PR after review ([ADR 0009](0009-runner-handoff-runs.md),
[ADR 0012](0012-handoff-runs-and-chats-get-the-github-token.md)). A review round records the
findings on a PR, the answers, the verdicts of the reviewer and the head that the round covers.
GitHub records the checks of the PR head and the conflicts of the PR. With this data, a rule can
decide whether a PR is ready to merge.

No runner tool merges a PR. The push gate blocks `gh pr merge`, but the gate of
[ADR 0007](0007-runner-implementation-runs-commit-and-push.md) is not a sandbox.

## Decision

- The merge rule is one pure function in `packages/contract/src/merge.ts`. It takes structured
  data about the PR, its checks, its newest review round and the watch. It gives `merge`, `wait`
  or `hold`, and each reason that applies. It does no I/O and calls no model.
- A hold reason wins over a wait reason. The rule gives `merge` only when no reason applies.
  When a value is not known, the rule does not give `merge`.
- The rule waits while the data can still change: a pending check, a round that is not closed,
  a reviewer run that is active, or a question of the watch that waits.
- The rule holds a PR that a person must look at. Examples are a failed check, conflicts, a
  path that matches a hold path, a finding that is not resolved, and a reviewer run that did not
  end `done`.
- The rule holds a PR after a push after the review, when a commit after the round has changes
  of its own. A clean merge of the base has no changes of its own, so it does not hold.
- A handoff run closes its round only at a head with no conflict against the base of its PR.
- The merge check of the runner process gathers the input of the rule for each open watch with
  a PR that is not merged and no active run. It stores the verdict on the watch. When the rule
  gives `merge`, it merges the PR at the head that it read, with its own GitHub token.
- Agents never merge. No run gets a merge tool.
- The runner settings of the team set the rule
  ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md)): `auto_merge` (`never`
  or `rules`, default `never`) and `merge_hold_paths`. The settings hold the default hold paths.
- A change to the rows of the rule needs a change to this ADR.

Rejected: a merge tool for the agent of a handoff run. The decision then comes from a model,
and the agent can merge a PR that the rule holds.

Rejected: a model call in the rule. The verdict must be the same for the same data, and a unit
test must cover each row.

## Consequences

- A PR that touches a hold path goes to a person. Ground rules, CI, migrations, the merge rule
  and the push gate stay with a person while a glob of the team matches them.
- With the default `auto_merge: never`, a person merges each PR.
- The watch page shows the verdict and its reasons, so a hold goes to the user.
- The merged-PR check of [ADR 0016](0016-the-merge-of-a-pr-files-the-leftover-extractions.md)
  applies to a merge by the runner, as to a merge by a person.

## Related

- ADRs: [0007](0007-runner-implementation-runs-commit-and-push.md),
  [0009](0009-runner-handoff-runs.md), [0012](0012-handoff-runs-and-chats-get-the-github-token.md),
  [0036](0036-the-store-holds-the-runner-settings-of-each-team.md),
  [0039](0039-a-handoff-run-hands-back-its-pr.md).
