# 0031. The runner picks the shape of a handoff run

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) adds a process profile for each team, and [ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md) makes it the bundle of the team. The `light` profile is not the `light` review of this ADR. WT-430 picks the steps of the `light` bundle.

[ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md) holds the threshold of each axis of rule 3, the limit of the size rule and the full review paths of rule 4: the `outputProofThreshold`, the `lightReviewThreshold`, the `skimMaxLines` and the `fullReviewPaths` of the settings of the team. A change of a threshold, of the limit or of the full review paths goes to the settings, not to the contract.

Status: accepted
Date: 2026-11-10

## Context

A handoff run runs the full process of `/handoff-pr` ([ADR 0009](0009-runner-handoff-runs.md)).
The process has the author's seat and the reviewer's seat with about 8 subagents, and screenshots
for a web change. Handoff runs are the largest cost of Watch Tower. In the 3 days before
2026-11-09 they took 67 of 113 run hours, 671 subagents and 81% of the tool calls.

A small PR, or a PR that changes no web page, does not need each part of that process. The
first message of a handoff run is `/handoff-pr <PR number>`, and the skill comes from the repo of
the PR. So the runner cannot change the process of one run.

## Decision

### Shapes

A handoff run has a shape on two axes:

- Proof: `shots` (the proof of `/proof-pr`: screenshots for a web change, video only when timing
  matters, and commands and their output for an api or runner change) or `output` (commands and
  their output only, no stack in a browser).
- Review: `full` (steps 1 to 3 of `/handoff-pr`: the slice grill agents, the reviewer's seat and
  the re-grill), `light` (one reviewer subagent runs `/grill-pr-review` and posts the round,
  the main agent fixes and answers, and a new reviewer subagent re-grills the fixes with the
  review lens and gives the verdicts) or `skim` (the main agent holds both seats and starts no
  subagent: it reads the diff, runs the tests, applies review lens §3 and posts the round, fixes
  and answers, re-grills its fixes with the revert check of each pinning test and gives the
  verdicts). Step 4 (the outstanding items) is the same for each value. In `skim`, the main agent
  also does the work that steps 4 and 5 give to another agent.

The safe value of the proof is `shots`, and the safe value of the review is `full`. The other
value of the proof is its cheap value. `light` and `skim` are the cheap values of the review.
A `skim` review writes and closes one review round, as the other values do: the merge rule of
[ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md) holds a PR with no closed
round. The proof axis changes the proof only for a PR with a web change. For a PR with no web
change, `shots` and `output` give the same proof.

`HandoffShape` in `packages/contract` holds the value of each axis and the reason for each value:
`jev`, `jev-unsure`, `no-jev`, `review-path`, `user`, `size` or `merge`. It also holds the Jev model that
answered, the two probabilities `pOutput` and `pLight`, the thresholds `outputThreshold` and
`lightThreshold` of the pick, the limit `skimMaxLines` of the size rule at the pick, and
`reviewPaths`: the paths of the branch that matched a full review path (rule 4), sorted, at most
20, and `[]` when no path matched. With no Jev answer, all seven are null. `Run.handoffShape`
stores it. It is null for a run that is not a handoff run, and null until the runner picks the
shape. A stored shape with a Jev answer and no threshold keys reads 0.8 for each threshold. A
stored shape with a Jev answer and no `skimMaxLines` key reads 50. A stored shape with no
`reviewPaths` key reads null. With no Jev answer, the read gives null for these keys. The shape
also holds `mergeScope`, the scope of the run (see The scope merge). A stored shape with no
`mergeScope` key reads null.

The reason `hold-path` is rule 4 of the shapes from before WT-845, when rule 4 read the merge hold
paths. A stored shape keeps it, and the watch page shows it. A write of a new shape with
`hold-path` gets 400.

### The pick

The runner picks the shape at the start of a handoff run, and sets `handoffShape` once. On
each claim of a handoff run, also when the run has a stored shape, the runner first
fast-forwards the branch to `origin/<branch>`, as for an answer run
([ADR 0025](0025-answer-runs-draft-the-replies-of-a-review-round.md)). When the two diverged,
the run fails, and the runner picks no shape. These rules apply in this order. The scope of the run
(see The scope merge) applies after rule 1 and before rule 2:

1. User override: when `Watch.fullHandoff` is true, the shape is `shots` and `full`, each with
   the reason `user`. The runner does not call Jev. `POST /watches/:id/full-handoff` sets the
   flag, and the watch page has a Full handoff toggle. The default is false. The pick ends here.
2. No Jev: when the runner has no `JEV_API_TOKEN`, cannot read the paths of the files that the
   branch changes, or the Jev call fails, the shape is `shots` and `full`, each with the reason
   `no-jev`. The pick ends here.
3. Jev: the runner calls Jev once. Jev gives `pOutput`, the probability that `output` proof is
   enough, and `pLight`, the probability that `light` review is enough. Each axis takes its cheap
   value with the reason `jev` when its probability is at or above its threshold. Otherwise it
   takes its safe value with the reason `jev-unsure`. The threshold of each axis is a setting of
   the team, 0.8 by default. The shape records the thresholds of its pick.
   The size rule applies after this rule, before rule 4: when the proof is `output`, each file
   of the branch has line counts (no binary file), and the added and removed lines of all files
   are at most the limit, the review is `skim` with the reason `size`. The limit is
   `skimMaxLines`, a setting of the team, 50 by default. The shape records the limit of its
   pick, also when the size rule does not give `skim`. The size rule reads the line counts that
   go to Jev. It does not read `pLight`: on 2026-11-14 the
   first 10 shaped runs had `pLight` at most 0.56, so a second `pLight` threshold does not apply.
   Only the size rule and the scope merge give `skim`.
4. Full review paths: this rule applies only after rule 3 and the size rule. When a path of a
   file that the branch changes matches a glob of `fullReviewPaths`, a setting of the team, the
   review is `full` with the reason `review-path`, and `reviewPaths` lists the paths that
   matched. This rule reads each path of the branch, also the paths that do not go to Jev. This
   rule wins over the answer of Jev and over the size rule. The proof axis stays as rule 3 gives
   it. Rule 4 reads the paths at the pick. A full review path that a fix of the run adds does not
   change the shape. When `fullReviewPaths` is empty, this rule never applies.
   The default `fullReviewPaths` are the files that give powers to a run: the merge rule and its
   check (`packages/contract/src/merge.ts`, `packages/runner/src/merge-check.ts`), the gate
   (`packages/runner/src/gate.ts`), the env of a run (`packages/runner/src/run-env.ts`), the
   MCP server build (`packages/runner/src/mcp-servers.ts`), the tool lists
   (`packages/runner/src/tools.ts` and the `*-tools.ts` files of the handoff, answer, issue,
   scoping, ops and test runs) and the PR URL check (`packages/runner/src/pr-url.ts`).
   Rule 4 does not read the merge hold paths
   ([ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md)). A PR that touches
   only a merge hold path gets its review from rule 3 and the size rule, and the merge rule of
   ADR 0021 still holds that PR for a person. On 2026-11-14, 23 of 35 shaped handoff runs got
   `full` with the reason `hold-path` when rule 4 read the merge hold paths, most for
   `docs/adrs/**`, `packages/contract/src/client.ts` and the migrations (WT-845).

### The scope merge

A handoff run after merge runs gets the scope `merge`: its review and its proof work only on the
delta, not on the whole branch (WT-895). `mergeScope` holds `since`, the full sha that the closed
round of the last done handoff run of the PR covers, and `commits`: the commits after `since`, up
to the head at the pick, with changes of their own, the oldest first. These are the `ownCommits`
of the merge rule of [ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md). A
clean merge of the base has no changes of its own. Null: the scope is the whole branch.

The runner finds the scope at the pick, after rule 1 and before rule 2:

| Case | `mergeScope` | Shape |
| -- | -- | -- |
| `Watch.fullHandoff` is true | null | rule 1 |
| No done handoff run of the PR with a closed round, or a run of a kind other than merge ended done after it, or no merge run ended done after it | null | rules 2 to 4 on the whole branch |
| Only merge runs ended done after the last done handoff run, the own commits are not empty, and a merge of `origin/<base>` into the head has no conflict | `{ since, commits }` | rules 2 to 4 on the delta |
| The same, and the own commits are empty, also when `since` is the head | `{ since, commits: [] }` | `output` and `skim`, each with the reason `merge`. No Jev call |
| Only merge runs ended done after the last done handoff run, and a merge of `origin/<base>` into the head has a conflict, or git cannot do the check, or the runner has no port for the check | null | rules 2 to 4 on the whole branch. The runner logs one line, but not when it has no port |
| The same, and `since` is not on the first-parent chain of the head (for example after a force push), git cannot read the own commits or the delta, or there are more than 50 own commits | null | rules 2 to 4 on the whole branch. The runner logs one line |
| The same, and an own commit is a merge whose second parent is not on `origin/<base>`, or a merge of more than two parents | null | rules 2 to 4 on the whole branch. The runner logs one line |

The base can move after the merge run, with a change that conflicts with the branch. Step 0 of the
run then resolves that conflict, and the delta of the own commits does not show the resolution. A
small delta with that conflict would get `skim` by the size rule. Thus the runner does the check of
`git merge-tree --write-tree` on `origin/<base>` and the head for each scope, before it reads the
delta.

The runs of the watch come in the order of their creation, and a handoff run is of the PR when its
last update is not before the time that the watch got the PR. A failed read of the review rounds
also gives null and one log line.

The delta of a commit: for a merge commit, its diff against the tree of the clean merge of its two
parents (`git merge-tree --write-tree`, also with conflicts), as `git show --remerge-diff` shows
it: the conflict markers of the automatic merge, then the resolution. For each other commit, its
diff against its parent. The runner sums the line counts of each path over the commits. On the
delta, Jev gets the files of the delta, the size rule counts their lines, and rule 4 reads their
paths. The reason `merge` goes only with a scope that has no commit, and such a scope always has
the reason `merge`. An own merge of another branch, for example `git merge --no-ff` of a side
branch or the merge of a `git pull`, gives no scope: its delta has only the resolution, not the
changes of the merged branch, so the run reviews the whole branch.

The first message of a run with a scope has one more block before the review of each value: it
names `since` and each commit. The review reads `git show --remerge-diff <sha>` for a merge commit
and `git show <sha>` for another commit, plus the commits that step 0 adds, and not the rest of
the branch. With no commit, the review opens the round at the head and closes it with no finding.
One more block before the proof of each value: the proof proves only the delta. Steps 4 and 6 do
not change: the round opens at the head and covers the new head.

Rejected:

- The whole branch after each merge run: the round of the last handoff run already covers it, and
  the delta is the only new code.
- The diff from `since` to the head: it holds the code of the base that a clean merge brings, which
  the PR does not change.

When the runner cannot store `handoffShape`, the run does not start. It fails with an error that
names the failed write, and a new start of the run picks again. So the stored shape is always
the shape that ran.

A resume of the same handoff run keeps the shape that it stored. The runner does not pick again.

### The Jev handoff call

The Jev call `handoff` sends the title and the description of the issue. It also sends the paths
of the files that the branch changes, each with its count of added lines and removed lines. It
sends the first 100 paths and the count of the other paths. It sends no diff and no file content.
It goes through the request path and the filter of [ADR 0015](0015-the-text-that-goes-to-jev.md).

### The instructions of a handoff run

The runner package (`packages/runner`) holds the instruction blocks of a handoff run. Each value
of each axis has one block. Three more blocks go to each run: step 0 (merge the base), step 4
(the outstanding items) and step 6 (close the records and close the round) of `/handoff-pr`.
The runner builds the first message of each handoff run from the blocks of its shape, in the order
of the steps. The first message is not `/handoff-pr <PR number>`.

The instructions come from the runner, not from the repo of the PR. The skills that the blocks
call (`grill-pr`, `grill-pr-review` and `proof-pr`) and the review lens still come from the repo
until WT-111 moves them into the runner. The session of a handoff run with a shape lists only
the skills that the blocks of its shape call. It does not list `handoff-pr`. A `skim` session
lists only `proof-pr`, and the system prompt of a `skim` run says that the main agent holds the
two seats.

A handoff run that started with `/handoff-pr <PR number>`, before the runner picked shapes, has no
shape. The runner does not pick a shape for it, and on each resume its session keeps the skill
list of ADR 0009, `handoff-pr` included.

A session that a user starts still runs `/handoff-pr` from the repo, with the full process.

Rejected:

- One shape for each repo: it does not see the size or the kind of a PR. WT-430 adds a limit for
  each repo on top of the shapes.
- The shape from `/handoff-pr` in the repo: the agent then picks its own process, and a PR can
  change the process that reviews it.
- The diff or the file content in the Jev call: Jev can keep the text that it gets
  ([ADR 0015](0015-the-text-that-goes-to-jev.md)), and the paths with their line counts are
  enough to judge the size and the kind of a PR.

### The outcome record

`Run.handoffOutcome` records what the review and the proof of a handoff run found, for the
calibration of the thresholds. The main agent records it with `record_handoff_outcome` in step 6,
before `close_review`. The push gate denies the tool to a subagent. A second call replaces the
record: when `close_review` fails and the agent fixes again, it records the new counts. A run
that ends with no call keeps a null record.

The record holds only the counts that the other records do not have:

| Field | Count |
| -- | -- |
| `sliceBlocking`, `sliceNonBlocking` | The findings of the step 1 slice grill of a `full` review, after the merge of the reports. Null in a `light` and in a `skim` review. |
| `regrillBlocking` | The new blockers that the re-grills of steps 3 to 6 found in the fixes, the sum of each pass. In a `skim` review, the re-grills of the main agent. |
| `proofDefects` | The defects that the step 5 proof showed. |
| `shotOnlyDefects` | Of them, the defects that only a screenshot or a video showed. Null when the proof took no shot, and in an `output` proof. |

The review round of the run holds the findings of the reviewer's seat, and
`scripts/handoff-stats` gives the later misses: the answer runs and the extractions after the
merge. `scripts/handoff-stats --buckets` puts each run in a bucket of 0.05 by its `pLight` and
by its `pOutput`, and counts the outcomes of each bucket. The `pLight` table has the columns
`skim`, `skim-regrill` and `skim-answers` for the `skim` runs. A run with a null probability is
in no bucket. A run with no outcome counts only in the `no-outcome` column of its bucket. Two more
tables give the count of the runs for each review reason, `review-path` and `hold-path`
included, and the count of the runs for each path of `reviewPaths`.
A run with a merge scope counts in rows of its own: the shape with `+merge`, the bucket with
`+merge`, the review reason with `+merge` and the size band `merge`. So the thresholds keep their
calibration on whole branches. On a merged PR, the merged column, the extractions and the reverts
count on the last handoff before the merge with no merge scope, and an answer run counts on the last
handoff before it with no merge scope. That handoff reviewed the whole branch, and a later run with
a merge scope reviewed only the delta. When each such handoff has a merge scope, the last handoff
gets them. A handoff of an earlier PR of the watch does not get them.
`scripts/handoff-stats --shapes` gives the cost of each shape, and of each size band and review,
against the faults that it found (the findings with a last answer of `fix` or `file`, and the
slice and re-grill blockers) and the faults that it missed (the answer runs, the extractions and
the reverts).

A `full` run with a slice-grill blocker is the proxy for a blocker that a `light` review misses.
The fix of that blocker comes before the reviewer's seat, so the proxy can only raise a
threshold. The eval of `packages/runner/eval/handoff` gives the first lower threshold. After it,
the `light` runs in the lower band give the direct outcome.

Rejected:

- Shadow mode, a `light` review that also runs on each `full` run: it doubles the cost of the
  review. It is an option only when the report shows that the proxy is the limit.

## Consequences

- A small PR that the size rule does not pick gets `light` review when Jev is sure, and a small web
  PR also gets `output` proof.
  When Jev is not sure, fails or has no token, the run gets the full process of `/handoff-pr`.
- A PR with `output` proof, no binary file and at most `skimMaxLines` changed lines gets `skim`
  review, with no subagent, when it touches no full review path.
- A PR that touches a full review path at the pick gets `full` review, also when Jev is sure. A
  full review path that a fix adds after the pick does not change the review.
- A PR that touches a merge hold path and no full review path gets the review of rule 3 and the
  size rule. It still waits for a person to merge it.
- The watch page shows the shape and the reason for each axis.
- `scripts/handoff-stats` gives the hours, the subagents, the tool calls and the misses of the
  handoff runs for each shape.
- `scripts/handoff-stats --buckets` gives the outcomes of the handoff runs for each bucket of
  `pLight` and `pOutput`, and the count of the runs for each review reason and for each matched
  full review path. A change of a threshold, of `skimMaxLines` or of `fullReviewPaths` goes to
  the settings of the team.
- A change to the steps of `/handoff-pr` goes to the instruction blocks in the runner too.
- Answer runs and merge runs keep their process.
- A handoff run after merge runs reviews and proves only the delta since the last done handoff
  run. A merge run that brings only clean merges of the base gives a `skim` review with no Jev call.
  The watch page shows the scope and `since` with the shape.

## Related

- ADRs: [0009](0009-runner-handoff-runs.md), [0015](0015-the-text-that-goes-to-jev.md),
  [0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md),
  [0034](0034-the-store-holds-the-instructions-of-the-runs.md).
- Skills: `handoff-pr` of the `wt` bundle (`/bundles/wt` in the web app).
- Issues: WT-758 (handoff shapes), WT-430 (a limit for each repo), WT-111 (the skills in the
  runner), WT-816 (the outcome record), WT-815 (the thresholds), WT-825 (the `skim` review),
  WT-814 (the thresholds in the team settings), WT-834 (the limit of the size rule in the team
  settings), WT-845 (the full review paths of rule 4), WT-715 (the handoff run after a merge run),
  WT-895 (the scope merge).
