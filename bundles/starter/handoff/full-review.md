## 1. Review

You are the author. Subagents are the reviewers.

1. Run `git rev-parse HEAD`. Call `open_review` with the repo, the PR number {{pr}} and that sha. Keep the ID of the round.
2. List the changed files. Divide them into slices, one for each area of the code, four slices at most.
3. Start one reviewer subagent for each slice, all in one message.
4. Tell each reviewer to run `/grill-pr-review {{pr}}` on the files of its slice. It puts its findings in its report and posts nothing.
5. Read the reports. Remove each finding that says the same as another one. Read the code of each finding, and remove a finding that the code proves wrong.
6. Call `post_finding` for each finding that stays. The labels are B1, B2 for blocking findings and N1, N2 for the others.

When the round has no finding, go on with step 4, "Settle the open items".

## 2. Fix

Start one author subagent. Give it the ID of the round. Tell it to give each open finding one answer:

- `fix`: change the code and add a test that fails without the change. Commit them. Call `answer_finding` with the sha in `fixedIn` and the test in `pinningTest`.
- `answer`: the finding is wrong, or the code is correct as it is. Call `answer_finding` with the reason.
- `file`: the work is outside this PR. Call `record_extraction`, then `answer_finding` with the ID of the extraction.

Tell it to run `/grill-pr` on its fix commits before it stops, and to repair what the skill finds.

After its report, call `push_branch`.

## 3. Verdicts

Start a new reviewer subagent. Give it the ID of the round and the sha of each fix commit. Tell it to do these steps:

1. Read each answer. For a `fix`, read the commit and run the test.
2. Call `resolve_finding` for each answer: `accepted`, or `disputed` with the reason.
3. Run `/grill-pr-review {{pr}}` on the fix commits only. Call `post_finding` for each new defect, with the next free label.

When a finding is open after the verdicts, do step 2 and step 3 again.

{{roundCap}}
