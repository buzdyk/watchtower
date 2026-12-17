# 0031. The runner picks the shape of a handoff run

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md): its `light` profile is not the `light` review of this ADR.
[ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md): the thresholds, limits and paths of this ADR are settings of the team.

Status: accepted
Date: 2026-11-10

## Context

A handoff run runs the full process of `/handoff-pr` ([ADR 0009](0009-runner-handoff-runs.md)):
two seats, about 8 subagents, and screenshots for a web change. Handoff runs are the largest cost
of Watch Tower. A small PR, or a PR with no web change, does not need each part of that process.
When the skill comes from the repo of the PR, the runner cannot change the process of one run.

## Decision

The runner picks a shape for each handoff run, on two axes:

- Proof: `shots` (the proof of `/proof-pr`) or `output` (commands and their output only).
- Review: `full` (the full review of `/handoff-pr`), `light` (one reviewer subagent) or `skim`
  (the main agent holds both seats and starts no subagent).

`shots` and `full` are the safe values. The runner picks the shape at the first claim, after it
fast-forwards the branch to `origin/<branch>`. These rules apply in order:

1. When the user sets the Full handoff flag of the watch, the shape is `shots` and `full`, with no
   Jev call.
2. With no Jev answer, the shape is `shots` and `full`.
3. Jev gives the probability that each cheap value is enough. An axis takes its cheap value at or
   above its threshold. The size rule then gives `skim` when the proof is `output` and the changed
   lines of the code files are at most the limit. The lines of test files do not count.
4. When the branch changes a full review path, the review is `full`. This rule wins over Jev, the
   size rule and the merge rule.

The Jev call gets the issue and the changed paths with their line counts, not the diff
([ADR 0015](0015-the-text-that-goes-to-jev.md)).

After a closed review round, a handoff run has a range: the commits with changes of their own
after the round. The pick, the review and the proof read only that range. When the range has only
merges of the base, the merge rule gives `skim`. When the range can hide code, the run reads the
whole branch.

The runner stores the shape once. When it cannot store the shape, the run fails with an error that
names the write. A resume keeps the stored shape and does not call Jev again. A run with no Agent
SDK session picks again when HEAD moved after the pick.

The bundle of the team ([ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md)) holds
the instruction blocks and the shape table of a handoff run. The predicates of the table are
runner code. The runner has no handoff files of its own. The api refuses a version whose handoff
files fail the checks. The runner then uses the last good version since its start. With no
handoff files, or with no good version, a handoff run fails at the claim. A resume loads the
version that the run recorded.
A run with a shape lists only the skills of its review, not `handoff-pr`. A run from before
shapes has no shape and keeps `handoff-pr`.

The merge check stays in code: a PR merges only when a review round covers its head
([ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md)).

The round cap limits the review rounds of a run after its first review. At the cap, the run asks
the user about each open blocker.

The main agent records the outcome of the run (`Run.handoffOutcome`) to calibrate the thresholds.
A `full` run with a slice-grill blocker is the proxy for a blocker that a `light` review misses.

Rejected:

- One shape for each repo: it does not see the size or the kind of a PR.
- The shape from `/handoff-pr` in the repo: a PR can then change the process that reviews it.

## Consequences

- A small PR gets a cheaper review and proof when Jev is sure. When Jev is not sure or fails, the
  run gets the full process.
- A PR that changes a full review path always gets `full` review.
- A merge of the base after a closed round costs only a `skim` review of the conflict fixes.
- A change of a threshold goes to the settings. A change of a rule or a block is a bundle version.
- A session that a user starts still runs `/handoff-pr` from the repo.

## Related

- ADRs 0009, 0015, 0021, 0034 and 0036, linked above.
