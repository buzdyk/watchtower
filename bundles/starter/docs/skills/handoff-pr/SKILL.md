---
name: handoff-pr
description: Make a PR ready for review. Bring the base in, review the diff from two seats, repair the findings and record the proof.
---

# Hand off a PR

The argument is the PR number. Do the steps in their order, in the worktree of the branch. `docs/agents/runner-tools.md` names the runner tool for each write.

Two seats work on the PR. The author repairs. The reviewer finds defects and gives verdicts. One agent never has the two seats for the same finding.

## 0. Bring the base in

1. Make sure that `git status` shows no changes.
2. Read the base: `gh pr view <pr> --json baseRefName`. Run `git fetch origin` and `git merge origin/<base>`.
3. Resolve each conflict, run the tests of the files that you changed, and commit the merge.
4. Push the branch.

## 1. Review

1. Open a review round on the head sha of the PR.
2. Start one reviewer subagent for each area of the diff, four at most. Each one runs `/grill-pr-review <pr>` on its files and reports its findings.
3. Remove the findings that repeat. Add each one that stays to the round, with a label: B for blocking, N for the others.

## 2. Fix

1. Start one author subagent. It gives each finding one answer: a fix with a test that pins it, a reason, or an extraction for work outside the PR.
2. It runs `/grill-pr` on its fix commits.
3. Push the branch.

## 3. Verdicts

1. Start a new reviewer subagent. It reads each answer and each fix commit, and runs the tests of the fixes.
2. It accepts or disputes each answer, and adds a finding for each new defect in a fix commit.
3. While a finding is open, do step 2 and step 3 again, two more times at most.
4. After that, ask the user about each blocking finding that is still open.

## 4. Settle the open items

1. Each blocking finding is accepted. Each other finding has an answer.
2. Ask the user each question that a subagent left in its report.
3. Read `gh pr checks <pr>`. Repair a failure that the diff caused.
4. Commit what belongs to the PR, and push the branch.

## 5. Record the proof

Run `/proof-pr <pr>`. When the proof shows a defect, repair it, add it to the round, and record that proof again.

## 6. Close the round

1. Make sure that the head of the PR is HEAD of the worktree.
2. In a run of the runner, call `record_handoff_outcome` with the counts of the run.
3. Close the round at the full sha of the head.
4. Mark the PR ready for review.
5. Report the findings and how each one ended, the link to the proof, and the extractions.

Do not merge the PR. A person merges it after the review.
