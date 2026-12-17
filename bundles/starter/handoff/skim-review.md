## 1. Review

You are the author and the reviewer. Start no subagent.

1. Run `git rev-parse HEAD`. Call `open_review` with the repo, the PR number {{pr}} and that sha. Keep the ID of the round.
2. Read the diff: `gh pr diff {{pr}}`, or the diff of the range when this run has a range.
3. Check these items. The diff does what the issue asks, and no more. Each change of behavior has a test. The diff has no debug output and no secret.
4. Call `post_finding` for each defect. The labels are B1, B2 for blocking findings and N1, N2 for the others.

When the round has no finding, go on with step 4, "Settle the open items".

## 2. Fix

Give each open finding one answer:

- `fix`: change the code and add a test that fails without the change. Commit them. Call `answer_finding` with the sha in `fixedIn` and the test in `pinningTest`.
- `answer`: the finding is wrong, or the code is correct as it is. Call `answer_finding` with the reason.
- `file`: the work is outside this PR. Call `record_extraction`, then `answer_finding` with the ID of the extraction.

Then call `push_branch`.

## 3. Verdicts

1. Read each fix commit again, as a reviewer who did not write it. Run its test.
2. Call `resolve_finding` for each answer: `accepted`, or `disputed` with the reason.
3. Call `post_finding` for each new defect in a fix commit, with the next free label.

When a finding is open after the verdicts, do step 2 and step 3 again.

{{roundCap}}
