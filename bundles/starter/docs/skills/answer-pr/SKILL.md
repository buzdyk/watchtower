---
name: answer-pr
description: Answer the open review threads of a PR in one pass. Each thread gets a fix, an answer or a filed issue, and one reply.
---

# Answer a review

The argument is the PR number. Work in the worktree of the branch of the PR. `docs/agents/runner-tools.md` names the runner tool for each write.

## §1 Pin the head

1. Read the head of the PR: `gh pr view <pr> --json headRefOid,baseRefName`.
2. Keep the full sha of `headRefOid`. It is the pinned head of this pass.
3. Make sure that the worktree has no changes, and that the branch has the pinned head.

## §2 Read the open threads

1. Run `scripts/open-threads <pr>` and read each thread to its last comment.
2. Run `scripts/open-threads <pr> --json` to get the ID of each thread.
3. Read the code at the path and the line of each thread, on the pinned head.

A thread with no open question still gets a reply.

The script gives the oldest 100 comments of a thread. When a thread has more, its text ends with the line `(more comments: ...)`, and `more` is true in its JSON. Then read the last comments of the thread on its page: the `url` of a comment opens it.

## §3 Triage each thread

Give each thread one of three types:

- `fix`: the reviewer is right, and the repair belongs in this PR.
- `answer`: the code is correct as it is, or the reviewer asked a question. The reply gives the reason.
- `file`: the reviewer is right, and the work is outside this PR.

When you cannot decide between two types, ask the user. Give your recommendation.

## §4 Fix

1. Do each `fix` in its own commit, on the current branch.
2. Each commit has a test that fails without the repair. This is the pinning test of the thread.
3. Run the tests of the files that you changed.
4. For each `file`, file the work as the binding says, and keep its title.

## §5 Review the fix commits

1. Run `/grill-pr` on the range from the pinned head to HEAD.
2. Repair each blocking finding in a new commit.
3. Do this step one time. It is not a new review of the PR.

## §6 Send

1. Write one draft reply for each thread, with the ID of the thread:
   - `fix`: the short sha of the commit and the name of the pinning test;
   - `answer`: the reason, in two or three sentences;
   - `file`: the title of the filed work.
2. Mark a thread to resolve when its fix is complete. Leave the other threads open for the reviewer.
3. Show the drafts to the user, and wait until the user says to send them.
4. Before the send, read the head of the PR again. When it is not the pinned head, stop and tell the user.
5. Push the branch, then post each reply to its thread and resolve the marked threads.

In a run of the runner, the system prompt says how this section ends.
