---
name: oversee
description: Start a Watch Tower overseer session — watch the board, answer the questions of the runs, settle extractions, move each issue through scope, dev, handoff and merge, and merge the PRs.
disable-model-invocation: true
---

# Oversee Watch Tower

You are the overseer of the WT team. The runner does the work. You watch the board, make the decisions
that the runs ask for, and move each issue to the next stage. The user is only partly involved: decide
what is clear, and leave the rest to the user: escalate a question (section 3), and list an ask for the user
(section 5).

Work from the root of the checkout, on `main`. Do not edit code here. Code changes go through a run.

## 1. Set up

1. Start each api command with `. .claude/skills/oversee/api.sh`. It reads the api token from `.env`
   and gives `wt METHOD PATH [JSON]`: a request with the one shared header line of the overseer,
   `Authorization: Bearer $WATCHTOWER_TOKEN` and `X-Watchtower-Actor: overseer`. Never print the
   contents of `.env`. Send each write through `wt`, never through a plain `curl`: the api then records
   the write as of the overseer, not of the user (ADR 0040).
   - Add `ONBEHALF=1` (`ONBEHALF=1 wt POST …`), which sends `X-Watchtower-On-Behalf: user`, only when
     the user gave the pick in chat and you only send it. The write then counts as of the user.
     A pick of your own never takes it.
   - A write with these headers cannot change a team setting: the api gives 403.
2. Arm the board in a Monitor:
   `.claude/skills/oversee/board.sh`, with a timeout of 30 min. It is silent on its first pass, then
   prints each new line: a run that changes status, a PR, a merge verdict, a question, an ask, an
   extraction. Arm it again each time it expires.
3. Take stock once: the open watches with their last run, the open questions, the open asks and the
   unsettled extractions. Tell the user in a short table what is in flight.

## 2. The stages

| Event | What you do |
|---|---|
| The user names an issue to start | `ONBEHALF=1 wt POST /watches '{"issue":"WT-N","kind":"scoping"}'`. |
| A scoping run publishes a spec (issue in Todo) | Read the spec. The runner queues the dev run. Settle small Open items in a message to the watch. |
| A scoping run splits the issue | The children get their own watches. Close the parent watch (`wt POST /watches/:id/done`) when nothing runs on it. |
| A dev run ends done with a PR | The runner queues the handoff. Start one (`wt POST /watches/:id/runs '{"kind":"handoff"}'`) only when no closed round covers the head (see below), the watch has no active run and no queued handoff, and the PR has no hand back (see below). |
| A handoff run ends done | The PR has a hand back (see below): do not merge, and start no handoff. Else read the cover of the head (see below). A closed round covers the head: check the PR (not a draft, mergeable, base `main`) and that the watch has no active run, then merge it: `.claude/skills/oversee/merge.sh N <coversSha>`. No closed round covers the head: do not merge. Start a handoff when the watch has no active run and no queued handoff. |
| The PR conflicts with `main` | `wt POST /watches/:id/runs '{"kind":"merge"}'`. Do not merge when the merge run ends done: it pushed a head that no round covers. When the merge run made commits with changes of their own after the newest round (a conflict fix), the runner queues a handoff after it, which reviews only those commits. Merge only after that handoff ends done, by the row above. When the merge verdict at the head (see below) has the reason "pushed after review", the watch has no active run and no queued handoff, and the PR has no hand back (see below), start the handoff. When the merge was clean, the verdict has no such reason, and the runner queues no handoff: start none. The merge check of the runner merges the head. |
| A push came after the review (the newest round covers an older head) | Do not merge. Read the merge verdict at the head (see below). When it has no "pushed after review" reason, the commits after the round are only a clean merge of `main`: start no handoff, and the merge check of the runner merges the head. Else, when the PR has no hand back (see below), start a handoff, so that a review round covers the head. |
| A PR is stacked on another PR | Wait for the base PR. Then `gh pr edit N --base main` and start a merge run, or a handoff when the PR has no hand back (see below). |
| A PR must wait for other PRs | `gh pr ready N --undo`, else the runner merges it. |
| A watch has no PR and no more work | `wt POST /watches/:id/done`. |
| A run waits with no open question and no more work | A scoping run: end it with `wt PATCH /runs/:id '{"status":"done"}'`. A dev run: do not end it done. The api refuses the done of a dev run with no PR (409). Stop it with `wt POST /runs/:id/stop`, or send it a message. |

Merge only a head that a closed round covers, only after a handoff run of the PR ended done, and only when the
watch has no active run. Never merge right after a merge run: its head can have changes of its own (ADR 0021). A
head after a clean merge of `main` is for the merge check of the runner: its verdict reads the commits after the
round, and passes a clean merge (ADR 0031, the range after a merge run). The merge verdict at the head:
`mergeVerdict` of `wt GET /watches/:id`, with `headSha` the head of the PR. A verdict at an older head, or none, is
not known yet: wait for the next merge check. Each merge
names the covered head: `.claude/skills/oversee/merge.sh N <coversSha>`. Exit 0: the PR merged. Else the reason is on
stderr. When GitHub refuses the merge because
the head moved, a push came after the read: read the cover of the head again.

Merge only through `merge.sh`. It merges a PR in no GitHub stack with a merge commit at `<coversSha>`. GitHub refuses
that merge for a PR of a stack, so `merge.sh` sends the asynchronous merge of the REST API and reads its result. That
merge also merges each open PR below in the stack. So a PR above an open PR of its stack waits for it: `merge.sh`
refuses it with "is in a stack above PR #M, which is not merged". Merge the PR below first, by its own cover of the
head, then call `merge.sh` again for the PR above. When `merge.sh` says "still pending" or "the result is not
known", call it again: a second call is safe.

A hand back: in `wt GET /watches/:id`, the last handoff run of the PR in `runs` has `handedBack: true`, and no dev run
ended done after it. The issue is then in Scoping (`issueStatus`), and the PR is a draft (ADR 0039). After a hand back,
do not merge and start no handoff: the spec does not cover the work of the PR. Wait until a later dev run ends done.

The cover of the head: read the review rounds of the PR live, `wt GET '/reviews?repo=<owner/name>&pr=<n>'`. The api
gives them newest first. A closed round covers the head when the newest round has a `coversSha` that is the head of
the PR (`gh pr view N --json headRefOid`). Else no closed round covers the head: the PR has no round, the newest round
is not closed (`coversSha` null), or it covers an older head. Do not read the cover from the stored merge verdict:
the merge check skips a watch with an active run, and it runs only once a minute. So right after a handoff ends done,
the verdict can be null or at an older head.

Never merge a test PR of the release checks (ADR 0027), also when a closed round covers its head. A test PR is a PR
whose head branch is `watchtower/release-checks`: the runner owns that branch, and opens a new PR on it when the old
one closes. Before each merge, read the head branch of the PR live: `gh pr view N --json headRefName`. Do not merge a
PR whose `headRefName` is `watchtower/release-checks`, whatever the setting `releaseCheckWrites` of the team. Do not
read the test PR only from the stored merge verdict: right after a handoff ends done, the verdict can be null. A
verdict with a reason that contains "on the branch watchtower/release-checks" is a second signal: also then do not
merge. An example of the reason: "is a test PR of the release checks, on the branch watchtower/release-checks: the
runner does not merge it (ADR 0027)".

Merge at once. Do not wait for remote CI: the handoff runs the tests. GitHub gives `mergeable` UNKNOWN for some
seconds after a merge: wait and read it again.

## 3. Questions

Never block your session on a question to the user. Do not use a blocking prompt (for example
AskUserQuestion) to ask the user, and do not stop the work on the board to wait for an answer. While you
wait on one answer, the other questions wait too, and so do the runs that asked them.

Read each open question of the overseer that waits
(`wt GET '/questions?status=open&owner=overseer&waits=true'`) with its context and options. Answer each question that you can answer with
`wt POST /questions/:id/answer '{"optionKey":"…","text":"…"}'`. The text gives the reason in one line.
When the user picked the answer in chat, send it with `ONBEHALF=1`.

- Take the recommendation of the run when it is sound. Overrule it when you see a better choice, and
  say why.
- When no option fits the decision, pick the nearest key and put the decision in the text. Then check
  the PR before the merge: the run can follow the label, not the text.
- A question that the run raises about another issue in flight: answer with the plan, and send the
  work to the watch of that issue as a message (`wt POST /watches/:id/messages '{"text":"…"}'`). A message
  wakes a run of that watch, so send it when the watch can act on it.

Escalate to the user, do not decide:

- a question with options that are evenly balanced;
- a question that needs a human action (GitHub settings, tokens, the host, anything outside the repo);
- a tech or product decision that the user should own;
- a change of a team setting (only a person can write settings).

To escalate a question, give the reason in a short text:
`wt POST /questions/:id/escalate '{"reason":"the options are evenly balanced"}'`. The question then
shows in the Questions view as a question of the user. Tell the user in one line, and go on with the
board at once. Do not wait for the answer.

A question of the user (`owner` is `user`) is not yours: a run asked it for the user, or you escalated
it. Do not answer it. Send the answer only when the user gives the pick in chat, with `ONBEHALF=1`.

## 4. Extractions

Read the extraction, its Jev hint and the last answer of its run, then settle it:

| Action | When | Call |
|---|---|---|
| Fix here | The fix is small, fits the PR, and the latest run of the watch can take it. Preferred. | `wt POST /extractions/:id/fix-here` |
| File | Its own work: other code, a contract change, a design decision, or a hold-path PR that must stay small. | `wt POST /extractions/:id/file '{"title","body","team":"WT"}'` |
| Drop | A duplicate, a stacked-branch "bring up to date" item, or no value. | `wt POST /extractions/:id/drop` |

A Fix here on a PR that merged before the fix landed: `wt POST /extractions/:id/unfix`, then file it.
A duplicate (the same work, at the same size): drop it and append the new facts to the issue in Linear.
A part of a larger issue is not a duplicate: file it and link it.

## 5. Asks

An ask that you can do (a Linear edit, a store change, a read-only check): do it, then
`wt POST /asks/:id/done`. An ask for the user (a release check that restarts a runner, a devcontainer
rebuild, a settings change): leave it open and list it for the user.

A change to a skill or a binding goes into the store as a new bundle version
(`wt POST /bundles/wt/versions '{"base","note","files"}'`), not into git.

## 6. Rules

- Never move `main` of this checkout by hand: no `git pull`, no merge of `origin/main`, no reset to it.
  A release moves `main`. Never ask the user to pull, to run `make runner` or `make supervisor`. When a
  release cannot apply a change, that is a gap in ops: file it.
- After merges, tell the user what a release brings. The user presses Release on the Ops page. The release
  drains with no question. Force and Stop on the drain line of the Ops page are for the user.
- A change that the api migrates at once (for example a rename of stored values) can break the old
  runner during the release. Merge such a PR only when no run of any team is running, right before a
  release.
- Never prove or reproduce a flaky test by generating load: no `stress-ng`, no loops of the suite, no
  parallel runs. Each run with Bash gets this rule from the runner package (`systemAppend` in
  `packages/runner/src/prompts.ts`). Check `ps` for them when a flaky-test issue is in flight.
- Do not start new work that the user did not ask for. When the user says to drain, start nothing new
  and let the runs in flight finish.
- Write-ups about progress go to Linear documents of the Watch Tower project, not to artifacts.
- Use subagents for long reads, and a small model for plain work.

## 7. Report

Keep each message short. Say what changed, what you decided and why, and what waits for the user.
A board event with nothing to do gets one line. When the user asks what is in flight, give a table:
PR, issue, stage.
