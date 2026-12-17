## 6. Close the round

1. Run `git status` and `git rev-parse HEAD`. The worktree must have no changes.
2. Compare HEAD with the head of the PR: `gh pr view {{pr}} --json headRefOid`. When they are not the same, call `push_branch`.
3. Call `record_handoff_outcome` with the counts of this run: the findings of step 1, the new blocking findings in fix commits, the defects of the proof, and the fix rounds.
4. Call `close_review` with the ID of the round and the full sha of the head of the PR.
5. When `close_review` reports a conflict with the base, do step 0 again. Review the merge commit as in step 1, then close the round at the new head.
6. Call `update_pr` with `ready: true`.
7. Reply with a summary: the count of findings and how each one ended, the link to the proof, the extractions, and the sha that the round covers.
