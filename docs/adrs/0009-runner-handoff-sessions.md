# 0009. Runner handoff sessions

Status: accepted
Date: 2026-10-25

## Context

`/handoff-pr` gets a PR ready for review. It merges the base into the PR branch and pushes it,
starts subagents that grill the PR in parallel, fixes and pushes, records the proof on the
Linear issue, rewrites the PR body, and marks a draft PR ready. The user runs it by hand in a
Claude Code session today.

The runner cannot run it. [ADR 0007](0007-runner-implementation-sessions-commit-and-push.md)
lets only the `open_pr` tool push, blocks `gh pr edit` and `gh pr ready` and the Linear writes,
and gives a session no GitHub or Linear token. A runner session also has no `Agent` tool and no
`Skill` tool.

The Agent SDK runs subagents through the `Agent` tool. A `PreToolUse` hook fires for the tool
calls of a subagent too, with `agent_id` in its input. So the push gate of the runner also
applies in a subagent.

## Decision

- A run will have the kind `handoff`. The user will start it from the watch page, on a watch
  whose issue has a branch with an open PR.
- A handoff session will run in the worktree of the issue, on the branch of the PR. Its first
  message will be `/handoff-pr <PR number>`.
- A handoff session will get the tools of an implementation session, and also `Agent` and
  `Skill`. It will load only the skills that `/handoff-pr` uses: `handoff-pr`, `grill-pr`,
  `grill-pr-review` and `proof-pr`.
- The main agent and each subagent of a handoff session will commit on the branch of the
  worktree, as `/handoff-pr` tells the agent that fixes. A commit needs no token, and the gate
  does not block it.
- The runner process still keeps the GitHub and Linear tokens. A handoff session will write
  through these runner tools, and through no other way. The main agent and each subagent will
  be able to call them:
  - `push_branch`: pushes the branch of the worktree to the PR branch. No force push.
  - `update_pr`: sets the body of the PR of the branch, and marks a draft PR ready for review.
  - `upload_proof`: uploads a file from the worktree as an attachment on the issue of the run.
  - `save_proof_document`: creates or updates a document on the issue of the run.
- The push gate of ADR 0007 stays as it is, for the main agent and for each subagent.
- Nothing merges, closes or creates a PR from a handoff session. A person merges the PR after
  review.
- When a skill says `git push`, `gh api` for the PR body, `gh pr ready` or a Linear write, a
  runner session uses the runner tool for it. A binding in `docs/agents/` will map each one, as
  `docs/agents/issue-tracker.md` does for filing.

Rejected: give the session a GitHub token and open the gate for its PR branch. The token would
reach every `Bash` command of the session and of each subagent, and the gate is not a sandbox
(ADR 0007).

## Consequences

- The handoff session will ask the user through `ask_question`, and the chat of the watch will
  show the questions. A subagent will have the `watchtower` tools too. This ADR does not limit
  which agent asks.
- The chat will get the text of each subagent. WT-154 will put the text of a subagent in one
  collapsed group.
- `/handoff-pr` and `/proof-pr` will work in a runner session and in a session that a user
  starts. Only the binding differs.
- A change to what a handoff session can push, merge or write needs a new ADR.

## Related

- ADRs: [0007](0007-runner-implementation-sessions-commit-and-push.md).
- Skills: [`handoff-pr`](../skills/handoff-pr/SKILL.md), [`proof-pr`](../skills/proof-pr/SKILL.md).
