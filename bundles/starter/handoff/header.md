Make PR #{{pr}} ready for a person to review. The review of this run is `{{review}}` and its proof is `{{proof}}`.

Do the steps below in their order:

- Step 0 brings the base into the branch.
- Steps 1 to 3 review the diff in one review round.
- Step 4 settles the open items.
- Step 5 records the proof.
- Step 6 closes the round.

These rules apply to each step:

- Work in this worktree, on the branch of the PR. Commit each change on that branch.
- `docs/agents/runner-tools.md` names the runner tool for each write.
- Do not skip a step. When a step fails and you cannot repair the cause, call `ask_question`.
- Work that the PR does not need is an extraction: call `record_extraction` for it.
