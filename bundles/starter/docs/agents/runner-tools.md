# Runner tools

A run of the runner has no token that can write to GitHub or to Linear. The runner holds the tokens, and the run writes through the `mcp__watchtower__` tools. This file maps each write of the skills to its tool.

In a session that a person starts, the tools are not there. Use `git`, `gh` and Linear as the skill says.

## The writes

| Write of a skill | Runner tool | Notes |
| --- | --- | --- |
| Push the branch | `push_branch` | It pushes HEAD to the branch of the PR, with no force. Commit first. |
| Set the PR body | `update_pr` with `body` | The body replaces the old one. Read the old body first and send all of it. |
| Mark the PR ready | `update_pr` with `ready: true` | |
| Upload a proof file | `upload_proof` | The file must be in the worktree. It returns the URL of the file. |
| Write a Linear document | `save_issue_document` | With no `id`, it makes a document. With `id` and `append: true`, it adds a section. |
| Open a review round | `open_review` | Give the repo, the PR number and the head sha. |
| Add a finding | `post_finding` | One call for each finding of the round. |
| Answer a finding | `answer_finding` | The type is `fix`, `answer` or `file`. |
| Give a verdict | `resolve_finding` | `accepted`, or `disputed` with the reason. |
| Close a review round | `close_review` | Give the full sha of the PR head. |
| Send the replies to the threads | `save_replies` | Only in an answer run. Give the pinned head sha and one reply for each thread. |
| File an issue | `record_extraction` | The user files it to Linear later. |
| Ask the user | `ask_question` | Only the main agent can call it. |

## What a run does not do

- It does not run `git push`. A handoff run calls `push_branch`. An answer run only commits.
- It does not run a `gh` command that writes, such as `gh pr edit`, `gh pr ready` or `gh pr review`.
- It does not call `gh api` with a method other than GET. Read the open threads with `scripts/open-threads`.
- It does not merge, close or open a PR.
- It does not write to Linear with the `mcp__linear__` tools. They only read.

## Which run has which tool

- A handoff run has all the tools of the table but `save_replies`.
- An answer run has `save_replies`, `record_extraction` and `ask_question`. The user sends the replies from the watch.
- A subagent cannot call `ask_question` or `save_replies`. It puts its questions and its draft replies in its report.
