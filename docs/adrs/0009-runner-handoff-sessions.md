# 0009. Runner handoff runs

Status: accepted
Date: 2026-10-25

## Context

`/handoff-pr` gets a PR ready for review. It merges the base into the PR branch and pushes it,
starts subagents that grill the PR in parallel, fixes and pushes, records the proof on the
Linear issue, rewrites the PR body, and marks a draft PR ready. The user runs it by hand in a
Claude Code session today.

The runner cannot run it. [ADR 0007](0007-runner-implementation-sessions-commit-and-push.md)
lets only the `open_pr` tool push, blocks `gh pr edit` and `gh pr ready` and the Linear writes,
and gives the agent of a run no GitHub or Linear token. A run of the runner also has no `Agent`
tool and no `Skill` tool.

The Agent SDK runs subagents through the `Agent` tool. A `PreToolUse` hook fires for the tool
calls of a subagent too, with `agent_id` in its input. So the push gate of the runner also
applies in a subagent.

## Decision

- A run will have the kind `handoff`. The user will start it from the watch page, on a watch
  whose issue has a branch with an open PR.
- A handoff run will run in the worktree of the issue, on the branch of the PR. Its first
  message will be `/handoff-pr <PR number>`.
- A handoff run will get the tools of an implementation run, and also `Agent` and `Skill`. The
  session lists only the skills that `/handoff-pr` uses: `handoff-pr`, `grill-pr`,
  `grill-pr-review` and `proof-pr`. The SDK enforces this limit for the main agent. The limit is
  meant for each subagent too. The first live run checks it.
- A handoff run has no `open_pr` and no `hand_back`. The issue stays In Review. The agent puts a
  gap in the spec in a question or an extraction. WT-193 tracks a hand-back for a handoff run.
- Only the main agent asks the user, with `ask_question`. A subagent that needs a decision stops
  with `QUESTIONS — PR #<n> <step>` and its questions. The push gate denies `ask_question` and
  `hand_back` to a subagent.
- The main agent and each subagent of a handoff run will commit on the branch of the
  worktree, as `/handoff-pr` tells the agent that fixes. A commit needs no token, and the gate
  does not block it.
- The runner process still keeps the GitHub and Linear tokens. The agent of a handoff run will
  write through these runner tools, and through no other way. The main agent and each subagent
  will be able to call them:
  - `push_branch`: pushes the branch of the worktree to the PR branch. No force push.
  - `update_pr`: sets the body of the PR of the branch, and marks a draft PR ready for review.
  - `upload_proof`: uploads a file from the worktree as an attachment on the issue of the run.
  - `save_proof_document`: creates or updates a document on the issue of the run.
- The push gate of ADR 0007 stays as it is, for the main agent and for each subagent.
- Nothing merges, closes or creates a PR from a handoff run. A person merges the PR after
  review.
- When a skill says `git push`, `gh api` for the PR body, `gh pr ready` or a Linear write, a
  run of the runner uses the runner tool for it. A binding in `docs/agents/` will map each one,
  as `docs/agents/issue-tracker.md` does for filing.

Rejected: give the agent of the run a GitHub token and open the gate for its PR branch. The
token would reach every `Bash` command of the agent and of each subagent, and the gate is not a
sandbox (ADR 0007).

## Consequences

- The main agent asks the user through `ask_question`, and the chat of the watch shows the
  questions. A subagent has the other `watchtower` tools. The questions of a run come from one
  agent.
- The chat will get the text of each subagent. WT-154 will put the text of a subagent in one
  collapsed group.
- `/handoff-pr` and `/proof-pr` will work in a run of the runner and in a session that a user
  starts. Only the binding differs.
- A change to what a handoff run can push, merge or write needs a new ADR.

## Related

- ADRs: [0007](0007-runner-implementation-sessions-commit-and-push.md).
- Skills: [`handoff-pr`](../skills/handoff-pr/SKILL.md), [`proof-pr`](../skills/proof-pr/SKILL.md).
