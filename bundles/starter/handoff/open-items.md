## 4. Settle the open items

1. Call `get_review` with the ID of the round. Each blocking finding must be accepted. Each other finding must have an answer.
2. Read the report of each subagent again. Ask each question that has no answer, with `ask_question`.
3. Make sure that each answer of the type `file` has its extraction.
4. Call `record_decision` for each decision that you took and that the user will want to know.
5. Run `gh pr checks {{pr}}` one time. When the diff caused a failed check, repair it and commit. When the base has the same failure, call `record_extraction`.
6. Run `git status`. Commit the changes that belong to the PR, and delete the files that do not.
7. Call `push_branch` when the branch has a commit that the PR does not have.
