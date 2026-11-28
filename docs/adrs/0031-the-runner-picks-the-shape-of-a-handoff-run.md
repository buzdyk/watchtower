# 0031. The runner picks the shape of a handoff run

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) adds a process profile for each team, and [ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md) makes it the bundle of the team. The `light` profile is not the `light` review of this ADR. WT-430 picks the steps of the `light` bundle.

[ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md) holds the threshold of each axis of rule 3, the limit and the test paths of the size rule and the full review paths of rule 4: the `outputProofThreshold`, the `lightReviewThreshold`, the `skimMaxLines`, the `testPaths` and the `fullReviewPaths` of the settings of the team. It also holds the round cap of the review, `maxHandoffRounds`. A change of a threshold, of the limit, of the test paths, of the full review paths or of the round cap goes to the settings, not to the contract. It gives the defaults of each team (Team row): `WT` gets the default `fullReviewPaths` of rule 4, and another team gets no `fullReviewPaths`.

[ADR 0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md) changes the claim for the branch `watchtower/release-checks`: when the branch diverged from `origin`, the runner moves it to `origin/<branch>`, and the run does not fail.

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
20, and `[]` when no path matched. It also holds `codeLines` and `testLines`: the added and
removed lines of the code files and of the test files that the pick read. With no Jev answer,
all nine are null, apart from a shape with a range that the pick read: it has `reviewPaths`,
`codeLines` and `testLines` (see the range section). It also holds `maxRounds`, the `maxHandoffRounds` of the settings at the
pick, also with no Jev answer. A `skim` of the size rule with no range also holds `head`, the HEAD
that the pick read. No other shape has `head`. `Run.handoffShape` stores the shape. It is null for a run that is
not a handoff run, and null until the runner picks the shape. A stored shape with a Jev answer
and no threshold keys reads 0.8 for each threshold. A stored shape with a Jev answer and no
`skimMaxLines` key reads 50. A stored shape with no `reviewPaths` key reads null, and a stored
shape with no `codeLines` and no `testLines` key reads null for them. With no Jev answer, the
read gives null for these keys. A stored shape with no `maxRounds` key reads null. When the claim of
the run keeps that shape, the first message gets the `maxHandoffRounds` of the current settings,
the claim logs it, and the stored shape keeps null.

The reason `hold-path` is rule 4 of the shapes from before WT-845, when rule 4 read the merge hold
paths. A stored shape keeps it, and the watch page shows it. A write of a new shape with
`hold-path` gets 400.

### The pick

The runner picks the shape at the start of a handoff run, and sets `handoffShape` once, apart
from the second pick of a run with no Agent SDK session below. On each claim of a handoff run,
also when the run has a stored shape, the runner first fast-forwards the branch to
`origin/<branch>`, as for an answer run
([ADR 0025](0025-answer-runs-draft-the-replies-of-a-review-round.md)). When the two diverged,
the run fails, and the runner picks no shape, apart from the branch of the test PR
([ADR 0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md)). The default shape table
([The instructions of a handoff run](#the-instructions-of-a-handoff-run)) applies these rules in this order:

1. User override: when `Watch.fullHandoff` is true, the shape is `shots` and `full`, each with
   the reason `user`. The runner does not call Jev. `POST /watches/:id/full-handoff` sets the
   flag, and the watch page has a Full handoff toggle. The default is false. The pick ends here.
2. No Jev: when the runner has no `JEV_API_TOKEN`, cannot read the paths of the files that the
   branch changes, or the Jev call fails, the shape is `shots` and `full`, each with the reason
   `no-jev`. The pick ends here. With a range of merges of the base that the pick read, this
   rule gives only the proof, `shots` with the reason `no-jev`: rule 4 or the merge rule gives
   the review (see the range section).
3. Jev: the runner calls Jev once. Jev gives `pOutput`, the probability that `output` proof is
   enough, and `pLight`, the probability that `light` review is enough. Each axis takes its cheap
   value with the reason `jev` when its probability is at or above its threshold. Otherwise it
   takes its safe value with the reason `jev-unsure`. The threshold of each axis is a setting of
   the team, 0.8 by default. The shape records the thresholds of its pick.
   The size rule applies after this rule, before rule 4: when the proof is `output`, each code
   file of the branch has line counts (no binary file), and the added and removed lines of the
   code files are at most the limit, the review is `skim` with the reason `size`. A test file is
   a file whose path matches a glob of `testPaths`, a setting of the team. Each other file is a
   code file. The lines of a test file do not count: on 2026-11-15, 65% of the changed lines of
   48 handoff PRs were in test files. A glob that matches code takes that code out of the size,
   so the globs stay narrow. The limit is
   `skimMaxLines`, a setting of the team, 50 by default. The shape records the limit of its
   pick, also when the size rule does not give `skim`. The size rule reads the line counts that
   go to Jev. It does not read `pLight`: on 2026-11-14 the
   first 10 shaped runs had `pLight` at most 0.56, so a second `pLight` threshold does not apply.
   With a range of merges of the base, the size rule does not apply: the merge rule gives the
   review. Only the size rule and the merge rule give `skim`.
4. Full review paths: this rule applies only after rule 3 and the size rule. When a path of a
   file that the branch changes matches a glob of `fullReviewPaths`, a setting of the team, the
   review is `full` with the reason `review-path`, and `reviewPaths` lists the paths that
   matched. This rule reads each path of the branch, also the paths that do not go to Jev. This
   rule wins over the answer of Jev, over the size rule and over the merge rule. The proof axis
   stays as rule 3 gives it, or is `shots` with the reason `no-jev` with a range of merges of the
   base and no Jev answer. Rule 4 reads the paths at the pick. A full review path that a fix of the run adds does not
   change the shape. When `fullReviewPaths` is empty, this rule never applies.
   The default `fullReviewPaths` of `WT` are the files that give powers to a run: the merge rule and its
   check (`packages/contract/src/merge.ts`, `packages/runner/src/merge-check.ts`), the gate
   (`packages/runner/src/gate.ts`), the env of a run (`packages/runner/src/run-env.ts`), the
   MCP server build (`packages/runner/src/mcp-servers.ts`), the tool lists
   (`packages/runner/src/tools.ts` and the `*-tools.ts` files of the handoff, answer, issue,
   scoping, ops and test runs), the find and the open of the test PR
   (`packages/runner/src/test-pr.ts`) and the PR URL check (`packages/runner/src/pr-url.ts`).
   Another team has no default `fullReviewPaths`
   ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md), Team row).
   Rule 4 does not read the merge hold paths
   ([ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md)). A PR that touches
   only a merge hold path gets its review from rule 3 and the size rule, and the merge rule of
   ADR 0021 still holds that PR for a person. On 2026-11-14, 23 of 35 shaped handoff runs got
   `full` with the reason `hold-path` when rule 4 read the merge hold paths, most for
   `docs/adrs/**`, `packages/contract/src/client.ts` and the migrations (WT-845).

When the runner cannot store `handoffShape`, the run does not start. It fails with an error that
names the failed write, and a new start of the run picks again. So the stored shape is always
the shape that ran.

A resume of the same handoff run keeps the shape that it stored. The runner does not pick again.

A run with a stored shape and no Agent SDK session went back to the queue before its agent
started. Its agent did not run on the stored shape. When the stored shape has a range, the claim
compares `range.to` with HEAD after the fast-forward. A `skim` of the size rule with no range
has `head`, the HEAD at the pick, and the claim compares `head` with HEAD. When they are not
equal, when the `skim` has no `head`, or when the runner cannot read HEAD, the claim picks again
with the rules of a first claim, and writes the new shape. The new shape replaces the stored
shape, and the runner logs one line with the old `to` or `head`, the new HEAD and the new shape.
A push after the first pick thus gets a review, and the `skim` of the merge rule or the size
rule applies only to the lines that it read. Another stored shape with no range reads the whole
branch at HEAD, so the claim keeps it. `PATCH /runs/:id`
replaces the stored shape only on a run with no `sdkSessionId`. On a run with an
`sdkSessionId`, another shape gets 409 `HANDOFF_SHAPE_IS_SET`.

### The range after a closed round

A merge run, a Fix here, an answer run or another push after a closed round gives a head that
no round covers. The commits of a merge run after the covered head are often only a clean merge
of the base. The runner applies the test of the merge verdict
([ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md)): the commits from the
`coversSha` of the newest round to the head with changes of their own (`ownCommits`). A clean
merge of the base has no changes of its own.

- After a merge run that ends done, the runner queues a handoff run only when such commits
  exist. With none, the merge verdict passes the head as it is, and no handoff run follows. A
  PR with no closed round, or commits that git cannot read, gets the handoff run.
- A handoff run whose PR has a closed round and such commits after it has a range, also after
  a dev run or an answer run: `from` is the `coversSha` of the newest round, `to` the head at
  the pick, and `commits` the commits with changes of their own, at most 50. The shape records
  the range. With no such commits or more than 50, or with `Watch.fullHandoff`, the shape has
  no range.
- A handoff run that handed back the PR at or after the reviewer run of the newest round also
  gives no range: the spec can change in Scoping, so the round does not cover the branch. A
  reviewer run that is not a run of the watch gives no range, as in the merge verdict. The log
  gets one line.
- In each case of the table, the pick drops the range, and the pick and the review read the
  whole branch. The log gets one line for each drop.

  | Case | Why the range hides code |
  | -- | -- |
  | A merge of origin/<base> into the branch has conflicts | Step 0 makes the resolution after the pick, and the range does not show it. |
  | A commit of the range has more than 2 parents, or 2 parents and a second parent that is not an ancestor of origin/<base> | The remerge diff of such a merge shows only the resolution, not the changes that the merge brings. |
  | The conflict check or a read of the parents fails | The runner cannot tell. |

  A merge of the base with a resolution by hand keeps the range: its remerge diff shows the
  resolution.
  The conflict check runs once, at the pick. When the base moves after the pick, or a run
  reuses its stored shape, and step 0 still makes a merge with conflicts, its merge commit is in
  the range.
- With a range, the pick reads only the own changes of these commits: the diff of a commit
  against its parent, and of a merge commit against the merge of its parents that git makes
  again (`git show --remerge-diff`). Jev, rule 4 and the size rule get these paths and their
  line counts, not the branch against its base. The size rule does not apply when the merge
  rule applies. The range records these paths in `files`, at
  most 100. `files` is null when the pick did not read them.
- A range of merges of the base: each commit of the range has 2 parents, and its second parent
  is an ancestor of origin/<base>. A range can also hold a commit with 1 parent after the
  newest closed round, for example of an answer run or a push of the user. Such a range does
  not get the merge rule: it gets rule 2, rule 3, the size rule and rule 4 as a branch with no
  range, on the files of the range. When the read of the parents fails, the merge rule does not
  apply, and the log gets one line.
- With a range of merges of the base, the runner reads the files of the range also with no
  `JEV_API_TOKEN`, so that rule 4 applies. When the read fails, the shape is `shots` and `full`
  with the reason `no-jev`, and `files` is null. With another range and no `JEV_API_TOKEN`, the
  runner does not read the files: the shape is `shots` and `full` with the reason `no-jev`.
- The merge rule: with a range of merges of the base and no match of rule 4, the review is
  `skim` with the reason `merge`, at any `pLight`, `skimMaxLines` and line counts. Jev picks only the proof: `output`
  with the reason `jev` or `shots` with the reason `jev-unsure`. With no Jev answer, the proof
  is `shots` with the reason `no-jev`. The shape records the same keys as a shape with no range:
  with a Jev answer the model, the probabilities, the thresholds and `skimMaxLines`, and with no
  Jev answer none of them. With or with no Jev answer, the shape records `reviewPaths`,
  `codeLines` and `testLines` of the read of the range. The own changes of a merge are conflict
  fixes against code that a review of the base already checked, so a skim is enough. On
  2026-11-25, each PR of WT-874 (#570, #572, #573) took most of an hour for its merge run and
  the full handoff after it. The reason `merge` applies only to the review, only to `skim` and
  only to a shape with a range. A handoff with no range keeps the rules above.
- With a range, the first message starts with a range block. The review and the proof read
  only the changes of the commits of the range, and post no finding on other code.
- The output proof of a shape with a range does not write the proof document again. It adds
  the section `## Output after <short sha>` at the end of the proof document, with the commands
  and their output for the changes of the range, the tests of the range at least. It takes no
  screenshots and starts no browser. The shots and the sections of the earlier round stay. The
  shots proof of a shape with a range stays as it is.
- The agent sends only the new section, with `save_issue_document` and `append: true`. The
  runner reads the stored markdown of the document from Linear and adds the section at its end.
  The Linear MCP gives the shots of a document as links that expire after 5 minutes, so a full
  write by the agent can break the shots. When the runner cannot read the stored content, it
  writes nothing. When the stored content already ends with the section, it writes nothing: a
  second append after a timeout does not add the section again.
- The section names the sha of the shots. `## Walkthrough` of the PR body keeps the sha of the
  shots and gets the line `Output after <short sha>: <link>`. A re-record appends a new section
  that names the section that it replaces.
- The watch page shows the range on the shape line of the run: `from..to` as short SHAs with a
  link to the compare view, and the count of the commits of the range (`own commits`). The
  compare view also shows the commits of the base that a merge brings. The reason `merge` shows
  as "after a merge run".
- `scripts/handoff-stats` gives a run with a range rows of its own, with `+range` in the key:
  in the main table and the shapes table the shape (`output/light+range`), in the pLight and
  the pOutput tables the bucket (`0.90-0.95+range`), and in the review reasons table the reason
  (`merge+range`, or `review-path+range` and `no-jev+range`). A skim run with the reason
  `merge` counts in the skim columns of the pLight table. In the size bands table its band is `range` (`range/light`). The review paths
  table counts a run with a range together with the other runs. The misses of a merged PR
  (the `merged` column, the extractions and the reverts) count on the last handoff run on the
  PR before the merge with no range, which reviewed the whole branch. With no such run, they
  count on the last handoff run before the merge.

### The Jev handoff call

The Jev call `handoff` sends the title and the description of the issue. It also sends the paths
of the files that the branch changes, each with its count of added lines and removed lines. It
sends the first 100 paths and the count of the other paths. It sends no diff and no file content.
It goes through the request path and the filter of [ADR 0015](0015-the-text-that-goes-to-jev.md).
With a range, the files are the files of the range, and a line after the issue tells Jev what the
range is. For a range of merges of the base, the line says that the run reviews again only the
changes of a merge after a review round. For each other range, the line says that the run
reviews the PR again after a closed review round. It says that the round and its proof cover the
branch before the round, with screenshots for a web change. It also says that the files are only
the changes of the commits after the round. Jev then judges `pOutput` and `pLight` on the range only. A minor
range gets `output` proof, and the size rule gives `skim` on the lines of the range.

### The instructions of a handoff run

The bundle of the team ([ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md)) holds
the instruction blocks of a handoff run and the shape table, in `handoff/`:

- The blocks: `handoff/<name>.md`. The header, the range block, the round-cap block, one block for
  each value of each axis, a second block of each proof for a shape with a range
  ([The range after a closed round](#the-range-after-a-closed-round)), and the blocks of step 0
  (merge the base), step 4 (the outstanding items) and step 6 (close the records and close the
  round) of `/handoff-pr`.
- The shape table: `handoff/shapes.json`. It names the header, the range block, the round-cap
  block and the steps in order, with the slots `review` and `proof`. For each review it names the
  block and the skills that the block calls. For each proof it names the block and the block for a
  shape with a range. It holds the rules of each axis as two ordered lists: each rule has a list
  of predicates, all of which must hold, and the value and the reason that it gives. The first
  rule that holds wins. The last rule of each list has no predicate: the default.

The names of the values are the values of `HandoffReview` and `HandoffProof`: the stored shape,
the Jev hint and `scripts/handoff-stats` read them. A new value needs a contract change.

The predicates are runner code, with fixed names: `fullHandoff`, `noJev`, `reviewPath`, `output`,
`light`, `small`, `range`, `rangeRead` and `merge`. The table orders and combines them, and has no
expression language. The numbers that the predicates read stay settings of the team
([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md)): a change of a threshold
and a change of the rules are two kinds of change. The facts that the shape records stay in code.
The default table gives rules 1 to 4, the size rule and the merge rule of this ADR.

A block has the placeholders `{{pr}}`, `{{rounds}}`, `{{roundCap}}`, `{{proof}}` and `{{review}}`.
The range block also has `{{from}}` and `{{commits}}`. The runner fills them.

At each claim of a handoff run, the runner reads the current version of the bundle and its
handoff files, with a cache of the parsed files by the ID of the version. The pick and the first
message use them, and the turn loads the same version. A new version applies to the next claim,
with no restart of the runner. A run that has its shape keeps it, and its session keeps its first
message. A resume of a run with a shape loads the version that the run recorded. The turn lists
the skills of the shape from the table of the version that it loads.

The api refuses a version with handoff files (400), and the runner does not use the handoff files
of such a version, when:

- a block that the table names is missing;
- a block has an unknown placeholder;
- a rule names an unknown predicate or value;
- a list of rules has no default last rule;
- a review lists a skill that the version does not have;
- for a case of a pick, the rules give a shape that `HandoffShape` refuses;
- for a case of a pick, a rule gives a reason whose predicates do not hold, for example `size`
  without `small`, or `merge` without `merge`;
- a block calls a skill (`/<name>`) that a review that can use the block does not list.

The runner then uses the handoff files of the last version of the same bundle that passed the
checks since the runner started; before that, the default files. It logs it. The runner package
keeps the default handoff files (`packages/runner/src/handoff/`). A version with no handoff files
gets the default files. `pnpm --filter @watchtower/api bundle:handoff` writes a new version of the
`wt` bundle: the files of the current version and the default handoff files.

The merge check stays in code: a PR merges only when a review round covers its head
([ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md)). A table or a block that
drops the review can leave a PR on hold with no round. It cannot merge a PR with no review. The
runner tools and their contracts stay in code too.

The instructions come from the bundle, not from the repo of the PR. The session of a handoff run
with a shape lists only the skills that its review lists. It does not list `handoff-pr`. In the
default table a `skim` review lists only `proof-pr`, and the system prompt of a `skim` run says
that the main agent holds the two seats.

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

### The round cap

Code with a race can give a new blocker after each fix, so a review that re-grills until it finds
no blocker can go on with no end. The `maxRounds` of the shape caps the review rounds of a handoff
run after its first review. A round fixes the open blocking findings, then re-grills the fixes and
gives the verdicts. When step 2 fixes a blocking finding, its fixes and their re-grill in step 3
are round 1. A fix of non-blocking findings alone is no round. The first message of the run gives
the cap: the runner writes it into step 3 of each review block and into step 6, and step 2 and
step 4 apply the cap of step 3. After the last round, the run fixes no more. With a cap of 0, the
run fixes no blocking finding in step 2. Each blocking finding that is still open goes to the user
with `ask_question`, with the options to fix it in this PR (one more round), to file it or to
accept it. The context of the question gives the mechanism of the finding and the rounds before
it. The run fixes it again only when the user picks fix. The cap applies to the rounds of one run,
not to the handoff runs of one PR.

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
| `rounds` | The review rounds after the first review that the run did, the rounds that the user added at the cap included. A stored record with no `rounds` key reads null. |

The review round of the run holds the findings of the reviewer's seat, and
`scripts/handoff-stats` gives the later misses: the answer runs and the extractions after the
merge. `scripts/handoff-stats --buckets` puts each run in a bucket of 0.05 by its `pLight` and
by its `pOutput`, and counts the outcomes of each bucket. The `pLight` table has the columns
`skim`, `skim-regrill` and `skim-answers` for the `skim` runs. A run with a null probability is
in no bucket. A run with no outcome counts only in the `no-outcome` column of its bucket. Two more
tables give the count of the runs for each review reason, `review-path` and `hold-path`
included, and the count of the runs for each path of `reviewPaths`.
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
  When Jev is not sure, fails or has no token, the run gets the full process of `/handoff-pr`,
  apart from a run after a merge run whose range has only merges of the base: it gets the
  `skim` review of the merge rule.
- A PR with `output` proof, no binary code file and at most `skimMaxLines` changed lines in its
  code files gets `skim` review, with no subagent, when it touches no full review path. Its tests
  do not count.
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
- A change to the steps of `/handoff-pr` goes to the handoff blocks of the bundle too. A change of a
  block or of a rule is a bundle version. The run records the version that it loaded
  (`bundleVersionId`).
- A step that needs a new runner tool, or a new predicate, needs a runner PR and a bundle version.
- A handoff run does at most `maxHandoffRounds` review rounds after its first review, unless the
  user picks fix for a blocker at the cap. The shape records the cap, and the outcome record the
  rounds that the run did.
- Answer runs and merge runs keep their process.
- A handoff run after a merge run whose range has only merges of the base costs only the review
  of the conflict fixes: one agent, the `skim` review, unless a fix touches a full review path.
  A range with another commit gets the review of rule 3 and the size rule. A clean merge of the base costs no
  handoff run.
- A handoff run after a closed round with a minor fix, for example of a Fix here, reviews and
  proves only the commits after the round: Jev judges the range, and the proof adds an output
  section to the proof document and keeps its shots.

## Related

- ADRs: [0009](0009-runner-handoff-runs.md), [0015](0015-the-text-that-goes-to-jev.md),
  [0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md),
  [0034](0034-the-store-holds-the-instructions-of-the-runs.md).
- Skills: `handoff-pr` of the `wt` bundle (`/bundles/wt` in the web app).
- Issues: WT-758 (handoff shapes), WT-430 (a limit for each repo), WT-111 (the skills in the
  runner), WT-816 (the outcome record), WT-815 (the thresholds), WT-825 (the `skim` review),
  WT-814 (the thresholds in the team settings), WT-834 (the limit of the size rule in the team
  settings), WT-845 (the full review paths of rule 4), WT-916 (the test files out of the size),
  WT-921 (the round cap), WT-895 (the range after a merge run), WT-1012 (the merge rule),
  WT-1022 (the range after each closed round), WT-949 (the blocks and the shape table in the
  bundle).
