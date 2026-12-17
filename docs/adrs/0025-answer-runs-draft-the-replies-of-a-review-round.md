# 0025. Answer runs draft the replies of a review round

> [ADR 0043](0043-watch-tower-has-no-release-checks.md) removes the release checks and the test PR that this ADR names.

Status: accepted
Date: 2026-10-31

[ADR 0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md) lets a check run start an answer run and send a reply round on the test PR, the open PR of the branch `watchtower/release-checks`, through the runner. On another PR, the user still starts the run and sends the round.

[ADR 0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md) changes the claim for the branch `watchtower/release-checks`: when the branch diverged from `origin`, the runner moves it to `origin/<branch>`, and the run does not fail.

## Context

`/answer-pr` works a review round on a PR. It pulls the open threads, triages each one as fix,
answer or file, commits the fixes with their pinning tests, and re-grills the fix commits. §6 of
the skill ends with drafts: the replies go out only after the user says to send them, and then
in one pass. A user runs it in a Claude Code session.

A handoff run ([ADR 0009](0009-runner-handoff-runs.md)) runs a skill on the PR of a watch, in the
worktree of the issue. It gets `GH_TOKEN`
([ADR 0012](0012-handoff-runs-and-chats-get-the-github-token.md)), so it can fetch and read the
PR and its threads. It writes to GitHub only through runner tools. The push gate of
[ADR 0007](0007-runner-implementation-runs-commit-and-push.md) denies `git push` and the gh
writes, for the main agent and for each subagent.

The api stores the draft replies of a round as a reply round of the watch (WT-615). The user
reads, edits and sends a round from the watch.

## Decision

- A run has the kind `answer`. The user starts it from the watch page ("Answer review"), or with
  `cli run <key> --kind answer`. The watch needs an issue, and the branch of the issue needs an
  open PR. The open PR must be the PR of the watch. A watch with no PR takes the open PR of the
  branch. The runner checks the PR again when the run resumes.
- An answer run runs in the worktree of the issue, on the branch of the PR. The runner fetches
  `origin` before the agent starts, and fast-forwards the branch to `origin/<branch>`. A branch
  that is only ahead of `origin` keeps its commits. When the two diverged, the run fails and no
  agent starts, apart from the branch of the test PR ([ADR 0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md)). The first message is `/answer-pr <PR number>`.
- An answer run gets the tools of a dev run, and also `Agent` and `Skill`. The session
  lists only the skills `answer-pr` and `grill-pr`.
- The session of an answer run gets `GH_TOKEN`, as the session of a handoff run.
- An answer run has no `open_pr`, `hand_back`, `push_branch`, `update_pr`, `upload_proof` or
  `save_issue_document`. The issue keeps its status.
- An answer run does not push and does not post. The push gate denies `git push`, each gh command
  that does not read, and each `gh api` call that is not a GET, so also a GraphQL mutation. The
  deny reason says that the user sends the replies from the watch.
- The agent commits the fixes on the branch of the worktree. It ends §6 of `/answer-pr` with the
  runner tool `save_replies`: the full pinned head sha of §1 and one draft reply for each thread. The
  runner adds the repo and the number of the PR, and the HEAD of the worktree as the push sha.
  The api stores the replies as a reply round in `draft`. A run that ends with no `save_replies`
  call ends done with no round. A run whose last `save_replies` call failed ends failed with that
  error.
- Only the main agent calls `save_replies` and `ask_question`. The gate denies them to a
  subagent.
- A thread triaged File becomes an extraction on the watch, through `record_extraction`. Its
  reply names the title of the extraction.
- Fix here is not available when the latest run of the watch is an answer run: Fix here pushes,
  and an answer run does not. The api refuses it with 409. The user files the extraction or fixes
  it in a handoff run.
- The runner, not the agent, sends the round when the user sends it from the watch. The send has
  no agent turn. The runner checks that the PR is open, that the PR head is the pinned head or the
  push sha, and that the worktree HEAD is the push sha. Then it pushes the push sha with no force, posts each reply
  and resolves each thread whose reply has resolve. The runner keeps the GitHub token for that
  write. After each post, the runner tells the api, and the api records the reply as posted. Thus a
  runner that stops before the end of a send does not post a reply two times.
- A failed post, push, check or resolve fails the round, and the posted replies stay posted. A
  failed resolve fails the round also when no reply is left to post. A new Send posts only the
  replies that are not posted, and resolves the threads of the posted replies again. Thus the api
  and the Replies panel let a failed round go again when a posted reply has resolve.

Rejected: let the agent post the replies after a question to the user. The question would pause
the run until the user answers, and the token in the session would write to GitHub from `Bash`,
where the gate is not a sandbox.

## Consequences

- The fix commits of an answer run stay local until the user sends the round. A new run in the
  same worktree sees them.
- A merge run pushes, so the runner queues no merge run in a watch whose newest reply round is in
  `draft`, `sending` or `failed`. A `sent` or `superseded` round lets the merge run go on. A
  `failed` round with each reply that is not dropped posted also lets it go on: a send posts only
  after its push, so only a resolve is left.
- The gate is not a sandbox: a command that the gate does not know, such as `curl` with the
  token, can still write to GitHub (ADR 0012).
- `/answer-pr` works in a run of the runner and in a session that a user starts. Only §6 differs:
  in a run it ends at `save_replies`. The binding `runner-tools.md` of the bundle of the team
  ([ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md)) holds it.
- A change to what an answer run can push or post needs a new ADR.

## Related

- ADRs: [0007](0007-runner-implementation-runs-commit-and-push.md),
  [0009](0009-runner-handoff-runs.md), [0012](0012-handoff-runs-and-chats-get-the-github-token.md),
  [0034](0034-the-store-holds-the-instructions-of-the-runs.md).
- Skills: `answer-pr` of the `wt` bundle (`/bundles/wt` in the web app).
