# 0011. Chats run in the primary checkout of the runner

[ADR 0012](0012-handoff-runs-and-chats-get-the-github-token.md) gives `GH_TOKEN` to the run of a chat. `SECRETS` still masks it.

[ADR 0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md) fast-forwards the primary checkout when it has no changes to tracked files. A new chat can start on a newer `main`.

Status: accepted
Date: 2026-10-25

## Context

The user runs a Claude Code session by hand in the devcontainer for the work on `main`: ADRs,
docs, Linear issues, git and `gh`, the repo skills. The web app cannot start a session of this
kind.

A watch without an issue gets a scoping run from the runner. The run works in `worktrees.root`, the
primary checkout of the runner (`WATCHTOWER_REPO`, a clone on `main`). It has only `Read`, `Glob`
and `Grep`, the `watchtower` tools and the Linear read proxy. It loads no user or project settings
(`strictMcpConfig`), and the push gate of
[ADR 0007](0007-runner-implementation-runs-commit-and-push.md) applies. The scoping runs of
issues also read `worktrees.root`.

The runner gives a run none of its tokens (`SECRETS` in `session-env.ts`). The devcontainer
has a `gh` login and the OAuth login of the Linear MCP server.

`GLOSSARY.md` uses "Chat" for the messages of a watch, the first tab of the watch page.

## Decision

A chat is a watch that starts without an issue, with write access to `worktrees.root`. A person
leads it. The person starts it and marks it done. A scoping run or an implementation run goes to
an output, a draft or a PR, and the runner drives it there. A chat has no output of its own.

A chat keeps all that a watch without an issue has: the messages turn by turn, the extractions,
which the person files to Linear, and the other features of a watch. The run of a chat has the
kind `chat`. It replaces the read-only scoping run of a watch without an issue.

A watch without an issue can take one Linear issue through `POST /watches/:id/issue`. Its runs
take the issue. The issue must be in the issue store and not closed. No other open watch and no
active run can have the issue. No request removes the link. A run gets the tools of the issue
from its next turn. It gets the draft tools only when it holds the draft of the issue.

The run of a chat works in `worktrees.root`, on `main`. It loads the setup of a normal Claude Code
session: the user, project and local settings, `AGENTS.md`, the repo skills, and the MCP servers
of `.mcp.json`. The runner gives the run its own `linear` server in place of the `linear` server of
`.mcp.json`: the same URL with no `Authorization` header. It has the default Claude Code tools and
the `watchtower` tools. It has no `Agent` tool, so a chat has no subagents.
[ADR 0009](0009-runner-handoff-runs.md) stays as it is.

The run of a chat has no push gate. The runner still gives it no token, and `SECRETS` stays as
it is. The run uses the logins of the devcontainer: `gh` for GitHub, and the OAuth login for the
Linear MCP server.

A chat commits on `main` and pushes `main` to `origin`, when the person asks. ADR 0007 keeps
this rule for sessions under `AGENTS.md` that a user starts, and the person leads a chat. The
gate of ADR 0007 is for runs that the runner drives with no user there. `AGENTS.md` still
applies: a feature goes to its own worktree and lands on `main` through a reviewed PR. A chat
pushes to `main` only the work that the user also commits on `main` by hand.

One chat at a time is open. The api refuses to start a chat while another chat is not done. The
web app shows the open chat. A new chat starts on the checkout as the last chat left it. The
scoping runs of issues read `worktrees.root` as it is, also while a chat is open.

The run of a chat has the permission mode `bypassPermissions`. No terminal is there to answer
a permission prompt. The deny rules of the settings and the hooks of the settings still apply.

Rejected:

- Give the run of a chat `GH_TOKEN` and `LINEAR_TOKEN`. The runner keeps its tokens for its own
  tools (ADR 0007).
- A chat next to the watch without an issue, as a separate thing. The two would have the same
  messages and extractions.
- Ask the person in the web app for each permission prompt. Each tool call would wait for the
  person.
- Two open chats. Two runs in one checkout change the same files and the same branch.

## Consequences

- A chat writes to the user's GitHub and Linear accounts with the logins of the devcontainer.
  When a login is missing, the chat has no access of that kind.
- The `linear` server of `.mcp.json` sends `LINEAR_TOKEN` in a header. A chat does not get
  `LINEAR_TOKEN`, so that server fails in a chat. The `linear` server of the runner sends no
  header, so the OAuth login of the devcontainer applies. A change to the Linear server in
  `.mcp.json` does not change the Linear server of a chat.
- Claude Code keeps an OAuth login for the name, the URL and the headers of a server. A login of
  the `linear` server of `.mcp.json` does not apply to the `linear` server of a chat. The Linear
  note of a chat gives the command that logs in to the server of the chat.
- A scoping run of an issue can read changes of a chat that are not committed or not pushed.
- A person who leaves a chat open blocks the next chat. Uncommitted changes of a chat that is
  done stay in the checkout for the next chat.
- The first tab of the watch page is "Messages". The ADRs before this one use "chat" for the
  messages of a watch.
- The direction is a chat that starts watches. That change needs its own decision.
- A change to what a chat can push or merge needs a new ADR.

## Related

- ADRs: [0004](0004-watch-tower-owns-the-agent-message-store-and-api.md),
  [0007](0007-runner-implementation-runs-commit-and-push.md),
  [0009](0009-runner-handoff-runs.md).
