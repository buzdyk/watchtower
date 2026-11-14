# 0011. Chats run in the primary checkout of the runner

[ADR 0037](0037-a-chat-takes-no-issue.md) removes the link of an issue to a watch without an issue (`POST /watches/:id/issue`): a chat takes no issue.

[ADR 0038](0038-a-chat-is-its-own-entity-not-a-watch.md) makes a chat a row of its own table `chats`, not a watch. It replaces the parts of this ADR that make a chat a watch and give its run the `watchtower` tools, the Consequence that a chat that starts watches needs its own decision, and the rejected option "a chat next to the watch without an issue, as a separate thing". The primary checkout and the setup of the session stay as they are, apart from the `watchtower` tools.

[ADR 0019](0019-chats-are-read-only.md) makes a chat read-only: no write tools, no `Bash`, no commit and no push. It also lets more than one chat be open.

[ADR 0012](0012-handoff-runs-and-chats-get-the-github-token.md) gives `GH_TOKEN` to the run of a chat. `SECRETS` still masks it.

[ADR 0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md) fast-forwards the primary checkout when it has no changes to tracked files. A new chat can start on a newer `main`.

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) gives each team its own runner, with one primary checkout. "The runner" is the runner of the team of the watch or the chat. A chat starts with a team, and the runner of that team claims it.

Status: accepted
Date: 2026-10-25

## Context

The user runs a Claude Code session by hand in the devcontainer for the work on `main`: ADRs,
docs, Linear issues, git and `gh`, the repo skills. The web app cannot start a session of this
kind.

A watch without an issue gets a scoping run from the runner. The run works in `worktrees.root`, the
primary checkout of the runner (`WATCHTOWER_REPO`, a clone on `main`). It has only `Read`, `Glob`
and `Grep`, the `watchtower` tools and the Linear read proxy. It loads the user, project and local
settings, and the `CLAUDE.md` files of its cwd and of the directories above it. It loads no MCP
servers other than the servers of the runner (`strictMcpConfig`). The push gate of
[ADR 0007](0007-runner-implementation-runs-commit-and-push.md) applies. The scoping runs of
issues also read `worktrees.root`.

The runner gives a run none of its tokens (`SECRETS` in `run-env.ts`). The devcontainer
has a `gh` login. It has no OAuth login for Linear: the `linear` server of `.mcp.json` sends
`LINEAR_TOKEN` of `.devcontainer/.env` in a header.

Before this ADR, `GLOSSARY.md` used "Chat" for the messages of a watch, the first tab of the
watch page.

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
of `.mcp.json`, which include Linear. It has the default Claude Code tools and the `watchtower`
tools. It has no `Agent` tool, so a chat has no subagents.
[ADR 0009](0009-runner-handoff-runs.md) stays as it is.

The run of a chat has no push gate. The runner gives it `LINEAR_TOKEN`, the token that the runner
reads from `.devcontainer/.env`. The `linear` server of `.mcp.json` sends it in a header. The run
uses the `gh` login of the devcontainer for GitHub. `LINEAR_TOKEN` stays in `SECRETS`, so the
runner masks its value in the text that the agent writes out.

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

- Keep `LINEAR_TOKEN` from the run of a chat, and use the OAuth login of the Linear MCP server.
  The devcontainer has no OAuth login for Linear.
- A chat next to the watch without an issue, as a separate thing. The two would have the same
  messages and extractions.
- Ask the person in the web app for each permission prompt. Each tool call would wait for the
  person.
- Two open chats. Two runs in one checkout change the same files and the same branch.

## Consequences

- A chat writes to the user's GitHub account with the `gh` login of the devcontainer. When the
  login is missing, the chat has no access to GitHub.
- A chat writes to Linear with `LINEAR_TOKEN`, the Linear API key of the runner. When the token
  is missing, the chat has no access to Linear. The token reaches each `Bash` command of a chat,
  so a chat can do in Linear all that the token allows.
- When the `linear` server of a chat fails, the runner posts a note. A new `LINEAR_TOKEN` in
  `.devcontainer/.env` applies after a rebuild of the container.
- A scoping run of an issue can read changes of a chat that are not committed or not pushed.
- The runner clone is at `/workspace/repos/watchtower`, in the devcontainer checkout. Claude Code
  reads up from the cwd, so the `CLAUDE.md` and `AGENTS.md` of `/workspace` load into a chat.
  The `.mcp.json` of `/workspace` can also load. The other runs work in the clone or in its
  worktrees (`.worktrees/<name>` in the clone), so the `CLAUDE.md` of `/workspace` and the
  `AGENTS.md` that it imports also load into them. `strictMcpConfig` keeps the `.mcp.json` of
  `/workspace` out of them. These files are a second copy of the same instructions, at the commit
  of the devcontainer checkout. That commit can be different from `main` of the
  clone. The fix is to move the runner clone out of `/workspace`, for example to a named Docker
  volume. That change needs a new ADR.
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
