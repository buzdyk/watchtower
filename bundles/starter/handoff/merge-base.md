## 0. Bring the base in

1. Run `git status`. When the worktree has changes or untracked files, call `ask_question`.
2. Read the base of the PR: `gh pr view {{pr}} --json baseRefName`.
3. Run `git fetch origin`, then `git merge origin/<base>`.
4. When the branch already has the base, go on with step 1, "Review".
5. Resolve each conflict, and keep the intent of the two sides. When a conflict changes behavior and the spec does not settle it, call `ask_question`.
6. After a conflict, run the tests of each file that you changed. `AGENTS.md` of the repo names the commands.
7. Commit the merge. Call `push_branch`.
