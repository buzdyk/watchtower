## 1. Review

You are the author. One subagent is the reviewer.

Start one reviewer subagent. Tell it to do these actions in order:

1. Run `git rev-parse HEAD`, and call `open_review` with the repo, the PR number {{pr}} and that sha.
2. Run `/grill-pr-review {{pr}}` on the full diff.
3. Call `post_finding` for each finding. The labels are B1, B2 for blocking findings and N1, N2 for the others.
4. Put the ID of the round in its report.

When the round has no finding, go on with step 4, "Settle the open items".

## 2. Fix

Give each open finding one answer yourself:

- `fix`: change the code and add a test that fails without the change. Commit them. Call `answer_finding` with the sha in `fixedIn` and the test in `pinningTest`.
- `answer`: the finding is wrong, or the code is correct as it is. Call `answer_finding` with the reason.
- `file`: the work is outside this PR. Call `record_extraction`, then `answer_finding` with the ID of the extraction.

Read the diff of your fix commits one time before you go on. Then call `push_branch`.

## 3. Verdicts

Start a new reviewer subagent. Give it the ID of the round and the sha of each fix commit. Tell it to do these steps:

1. Read each answer. For a `fix`, read the commit and run the test.
2. Call `resolve_finding` for each answer: `accepted`, or `disputed` with the reason.
3. Read the fix commits as a reviewer. Call `post_finding` for each new defect, with the next free label.

When a finding is open after the verdicts, do step 2 and step 3 again.

{{roundCap}}
