# 0007. Runner implementation runs commit and push

[ADR 0009](0009-runner-handoff-runs.md) adds runner tools that push the PR branch, change the PR and write the proof to Linear, for handoff runs.

[ADR 0011](0011-chats-run-in-the-primary-checkout.md) runs chat sessions without the push gate: a chat commits and pushes `main` when the person asks, and it gets `LINEAR_TOKEN`.

[ADR 0012](0012-handoff-runs-and-chats-get-the-github-token.md) gives `GH_TOKEN` to the session of a handoff run and of a chat.

[ADR 0019](0019-chats-are-read-only.md) makes a chat read-only: a chat does not commit and does not push, and it gets no `GH_TOKEN`.

[ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md) lets the runner process merge a PR that passes the merge rule, with its own token. A run still does not merge.

[ADR 0028](0028-dev-runs-and-handoff-runs-save-documents-of-their-issue.md) gives a dev run `save_issue_document` and `upload_proof`, and ends a dev run done with a document of its issue and no PR.

[ADR 0035](0035-pull-and-release-merge-origin-main-into-local-commits-and-push-main.md) lets the supervisor of an ops run merge `origin/main` into local commits of `main` and push `main`, with the git credentials of the checkout.

Status: accepted
Date: 2026-10-23

## Context

`AGENTS.md` says that an agent commits and pushes only when the user asks. The Watch Tower runner
starts implementation runs that go from a spec to a draft PR. No user is there to ask for a
commit. Each run works in its own worktree, on the branch of its Linear issue (WT-33).

## Decision

- The agent of a runner implementation run commits on the branch of its worktree. It does not change the
  branch.
- Only the `open_pr` tool of the runner pushes. It pushes only the branch of the worktree, and it
  opens a draft PR for that branch.
- Nothing merges from a run. A person merges the PR after review.
- The runner gives the agent of a run no GitHub or Linear token. The runner keeps the tokens for its own
  tools.
- The agent of a run gets read-only access to Linear through an in-process MCP server in the runner. That
  server forwards only the read tools of the Linear MCP server, as `mcp__linear__` tools, and
  refuses every other call. The Linear token stays in the runner.
- The agent of a run writes to its own issue only through the `watchtower` tools.
- A `PreToolUse` hook in the runner blocks these calls and gives the reason to the agent:
  - every `git push` from `Bash`;
  - `gh pr create`, `merge`, `close`, `edit`, `ready` and `reopen`;
  - `gh api` calls that write;
  - `Edit`, `Write` and `NotebookEdit` on a path outside the worktree;
  - every `mcp__linear__` tool that does not read.
- Agent sessions under `AGENTS.md` that a user starts keep the rule: commit only when the user asks.

## Consequences

- The hook is a safety check, not a sandbox. `Bash` can still write outside the worktree by
  other means, for example with a script or a git alias.
- A run that has uncommitted changes, or no commits ahead of the base, cannot open a PR.
  `open_pr` tells the agent what to do.
- A change to what a run can push or merge needs a new ADR.

## Related

- ADRs: [0003](0003-workflow-statuses.md).
