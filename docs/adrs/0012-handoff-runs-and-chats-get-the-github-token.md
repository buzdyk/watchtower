# 0012. Handoff runs and chats get the GitHub token

[ADR 0019](0019-chats-are-read-only.md) takes `GH_TOKEN` from a chat. Only a handoff run and an answer run
([ADR 0025](0025-answer-runs-draft-the-replies-of-a-review-round.md)) get it.

[ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md) lets the runner process merge a PR that passes the merge rule, with its own token. A handoff run still does not merge.

[ADR 0026](0026-the-runner-process-publishes-each-done-release-to-github-and-linear.md) lets the runner process write the GitHub release of a `done` release, with its own token. No session gets a new token.

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) gives each team its own devcontainer `.env`: its `GH_TOKEN` reaches only the repo of its runner, and its `LINEAR_TOKEN` only its team. The rules of this ADR stay for each runner.

Status: accepted
Date: 2026-10-25

## Context

In the devcontainer, `gh` and git get their GitHub auth only from the `GH_TOKEN` env var.
`.devcontainer/.env` sets it, and the git credential helper is `gh auth git-credential`. The
repo is private.

The runner removes `GH_TOKEN` and `GITHUB_TOKEN` from the env of each session (`SECRETS` in
`run-env.ts`, [ADR 0007](0007-runner-implementation-runs-commit-and-push.md)). So the
agent of a run cannot fetch `origin` or read a PR. A handoff run
([ADR 0009](0009-runner-handoff-runs.md)) needs both: `/handoff-pr` merges `origin/<base>`,
and the review lens reads the PR, its diff and its open threads with `gh`. A chat
([ADR 0011](0011-chats-run-in-the-primary-checkout.md)) uses "the logins of the devcontainer",
and that login is the same `GH_TOKEN`.

## Decision

- The session of a handoff run and the session of a chat get `GH_TOKEN` in their env.
- Scoping and implementation runs get no GitHub token. An implementation run pushes only
  through `open_pr`.
- `GH_TOKEN` stays in the list of runner secrets. The runner masks its value in the text that
  the agent writes out, as for the other secrets.
- The push gate of ADR 0007 stays on in a handoff run, for the main agent and for each
  subagent. A handoff run still pushes and changes its PR through the runner tools of ADR 0009.
- Nothing merges from a handoff run. A person merges the PR after review.

Rejected: a separate read-only token. It is one more secret to create and renew, for a gate
that stays in place either way.

## Consequences

- The token reaches each `Bash` command of a handoff run, of each of its subagents and of a
  chat. The gate is not a sandbox: a command that the gate does not know, such as `curl` with
  the token, can write to GitHub.
- A handoff run can fetch, merge the base and read its PR and threads. WT-194 builds this.
- An implementation run cannot fetch. The runner fetches origin for it, with its own token,
  before each turn: in the root before `make worktree` for the first turn, and in the worktree
  before each resume. When a fetch fails, the turn starts on the refs that it has.
- A chat can use `gh` for all that the token allows. ADR 0011 still applies: a change to what a
  chat can push or merge needs a new ADR.

## Related

- ADRs: [0007](0007-runner-implementation-runs-commit-and-push.md),
  [0009](0009-runner-handoff-runs.md), [0011](0011-chats-run-in-the-primary-checkout.md).
