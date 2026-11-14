# 0039. A handoff run hands back its PR

Status: accepted
Date: 2026-11-14

## Context

A handoff run ([ADR 0009](0009-runner-handoff-runs.md)) gets a PR ready for review. It has no
`hand_back`. When the spec does not cover the work of the PR, or when the fixes of the grill are
too much for one PR, the run can only ask the user or record an extraction. The PR then stays in
no known state: it can be ready, with a round that is not closed.

A scoping run fixes a spec or splits an epic
([ADR 0008](0008-watch-tower-holds-the-spec-until-scoping-is-complete.md)). A dev run that starts
after it gets the same PR from `open_pr`, because `openDraftPr` gives the open PR of the branch.

## Decision

- A handoff run gets `hand_back({ reason, gap })`. The reason is `underscoped` (the spec does not
  cover the work of the PR) or `too-big` (the fixes of the grill are too much for one PR). Only
  the main agent calls it. The push gate denies it to a subagent, as in ADR 0009.
- `hand_back` puts the PR back to draft through the runner (`ready --undo` of the `gh` CLI). A PR
  that is a draft gets no write. When the undo fails, the call is a tool error: the issue keeps
  its status and gets no comment.
- After the draft, `hand_back` adds one comment to the issue:
  `Handed back by Watch Tower (<reason>): <gap>`, and each finding of the newest review round of
  the PR that the run opened (`reviewerRunId`) and that is not accepted (label, severity, status,
  scenario). A round of another run is not in the comment: it is not the grill of this run. An
  answered finding is in the list: its verdict is still to come. When each finding is accepted,
  the comment says "No open findings.". When the run opened no round, the comment says "This run
  opened no review round.". A second call adds no second comment. Then the issue moves to Scoping, and the run ends done.
- The review round stays open. The merge rule
  ([ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md)) holds the PR: it is a
  draft. A round that the run opened also holds it: the round is not closed.
- The run records the hand back in `Run.handedBack`. `hand_back` sets it after the move to
  Scoping, before it returns, with the runner of the turn. The end of the turn sends it again.
  Only a handoff run takes it.
- A handoff run with `handedBack` does not count as the handoff of its PR. After the next dev run
  ends done with the PR, the runner queues a new handoff run.
- A later turn of the run that ends done with no `hand_back` sets `handedBack` to false when the
  issue is not in Scoping: the user scoped the issue again, and the turn did the handoff of the
  PR. The run then counts as the handoff of its PR again. While the issue is in Scoping, the run
  keeps the flag.
- A handoff run still does not merge, close or create a PR. A merge run and an answer run have no
  `hand_back`.

Rejected: find the hand back from the Linear comment with the prefix. The comment does not name
its run, so the queue cannot tell which handoff run handed back.

## Consequences

- An underscoped or too-big PR goes back to Scoping as a draft, with the findings that are not
  accepted on the issue. The next dev run works on the same PR.
- The runner tools binding of the bundle of each team
  ([ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md)) tells a handoff run when to
  call `hand_back`.

## Related

- ADRs: [0008](0008-watch-tower-holds-the-spec-until-scoping-is-complete.md),
  [0009](0009-runner-handoff-runs.md),
  [0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md).
