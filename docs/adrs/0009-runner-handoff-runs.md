# 0009. Runner handoff runs

> [ADR 0043](0043-watch-tower-has-no-release-checks.md) removes the release checks and the test PR that this ADR names.

[ADR 0012](0012-handoff-runs-and-chats-get-the-github-token.md) gives `GH_TOKEN` to the session of a handoff run, which this ADR rejected. The push gate and the runner tools stay.

[ADR 0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md) gives `push_branch` to the merge runs.

[ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md) lets the runner process merge a PR that passes the merge rule, with its own token. A handoff run still does not merge.

[ADR 0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md) lets a check run start a handoff run on the test PR, the open PR of the branch `watchtower/release-checks`, through the runner.

[ADR 0028](0028-dev-runs-and-handoff-runs-save-documents-of-their-issue.md) renames `save_proof_document` to `save_issue_document`, gives it and `upload_proof` to dev runs too, and records each save in the api.

[ADR 0031](0031-the-runner-picks-the-shape-of-a-handoff-run.md) changes the first message of a handoff run: it is the instructions of the shape of the run, from the handoff files of the bundle version of the run ([ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md)), not `/handoff-pr <PR number>`. The session of a run with a shape lists only the skills of the blocks of that shape. A run whose first message is `/handoff-pr <PR number>` has no shape, and its session keeps the skill list below.

[ADR 0039](0039-a-handoff-run-hands-back-its-pr.md) gives a handoff run `hand_back`: it puts its PR back to draft and moves the issue to Scoping.

Status: accepted
Date: 2026-10-25

## Context

`/handoff-pr` gets a PR ready for review. It merges the base into the PR branch and pushes it,
starts subagents that grill the PR in parallel, fixes and pushes, records the proof on the
Linear issue, rewrites the PR body, and marks a draft PR ready. The user runs it by hand in a
Claude Code session today.

The runner cannot run it. [ADR 0007](0007-runner-implementation-runs-commit-and-push.md)
lets only the `open_pr` tool push, blocks `gh pr edit` and `gh pr ready` and the Linear writes,
and gives the agent of a run no GitHub or Linear token. A run of the runner also has no `Agent`
tool and no `Skill` tool.

The Agent SDK runs subagents through the `Agent` tool. A `PreToolUse` hook fires for the tool
calls of a subagent too, with `agent_id` in its input. So the push gate of the runner also
applies in a subagent.

## Decision

- A run will have the kind `handoff`. The user will start it from the watch page, on a watch
  whose issue has a branch with an open PR. The open PR must be the PR of the watch. A watch
  with no PR takes the open PR of the branch.
- A handoff run will run in the worktree of the issue, on the branch of the PR. Its first
  message will be `/handoff-pr <PR number>`.
- A handoff run will get the tools of a dev run, and also `Agent` and `Skill`. The
  session will list only the skills that `/handoff-pr` uses: `handoff-pr`, `grill-pr`,
  `grill-pr-review` and `proof-pr`. The SDK will enforce this limit for the main agent. The limit
  is meant for each subagent too. The first live run will check it.
- A handoff run will have no `open_pr`. ADR 0039 gives it `hand_back`, which moves the issue to
  Scoping. For a smaller gap in the spec, the agent will put it in a question or an extraction, and
  the issue will stay In Review.
- Only the main agent will ask the user, with `ask_question`. A subagent that needs a decision
  will stop with `QUESTIONS — PR #<n> <step>` and its questions. The push gate will deny
  `ask_question` and `hand_back` to a subagent.
- The main agent and each subagent of a handoff run will commit on the branch of the
  worktree, as `/handoff-pr` tells the agent that fixes. A commit needs no token, and the gate
  does not block it.
- The runner process still keeps the GitHub and Linear tokens. The agent of a handoff run will
  write through these runner tools, and through no other way. The main agent and each subagent
  will be able to call them:
  - `push_branch`: pushes the branch of the worktree to the PR branch. No force push.
  - `update_pr`: sets the body of the PR of the branch, and marks a draft PR ready for review.
  - `upload_proof`: uploads a file from the worktree as an attachment on the issue of the run.
  - `save_issue_document`: creates or updates a document on the issue of the run.
- The push gate of ADR 0007 stays as it is, for the main agent and for each subagent.
- Nothing merges, closes or creates a PR from a handoff run. A person merges the PR after
  review.
- When a skill says `git push`, `gh api` for the PR body, `gh pr ready` or a Linear write, a
  run of the runner uses the runner tool for it. A binding of the bundle of the team
  ([ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md)) maps each one, as
  `issue-tracker.md` does for filing.

Rejected: give the agent of the run a GitHub token and open the gate for its PR branch. The
token would reach every `Bash` command of the agent and of each subagent, and the gate is not a
sandbox (ADR 0007).

## Consequences

- The main agent will ask the user through `ask_question`, and the chat of the watch will show
  the questions. A subagent will have the other `watchtower` tools. The questions of a run will
  come from one agent.
- The chat will get the text of each subagent. WT-154 will put the text of a subagent in one
  collapsed group.
- `/handoff-pr` and `/proof-pr` will work in a run of the runner and in a session that a user
  starts. Only the binding differs.
- A change to what a handoff run can push, merge or write needs a new ADR.

## Related

- ADRs: [0007](0007-runner-implementation-runs-commit-and-push.md),
  [0034](0034-the-store-holds-the-instructions-of-the-runs.md).
- Skills: `handoff-pr` and `proof-pr` of the `wt` bundle (`/bundles/wt` in the web app).
