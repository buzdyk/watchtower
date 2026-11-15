# 0040. The overseer marks its writes

Status: accepted
Date: 2026-11-14

## Context

The overseer session (`/oversee`) calls the api with the token of the user. The api has one token, so it
records each write of the overseer as a write of the user. `GET /feed?actor=user` and
`scripts/interventions` then count the decisions of the overseer as interventions of the user.

## Decision

The overseer sends a request header on each write. The api reads the headers into the writer of the request:

| Headers | actor | via |
| -- | -- | -- |
| none (the web, a script) | `user` | `null` |
| `X-Watchtower-Actor: overseer` | `overseer` | `overseer` |
| `X-Watchtower-Actor: overseer` and `X-Watchtower-On-Behalf: user` | `user` | `overseer` |
| `X-Watchtower-Actor` with another value | 400 | |
| `X-Watchtower-On-Behalf` without `X-Watchtower-Actor: overseer`, or with a value other than `user` | 400 | |

On behalf of the user: the user gave the pick in chat, and the overseer only sent it. The write counts as a
write of the user, and its via `overseer` keeps the trace.

The writes that the feed gives the actor `user` record the actor and the via of the writer: the answer of a
question, File, Drop and Fix here of an extraction (the Fix here message has the actor of its extraction), a
message to a watch or a chat, the start of a watch or a chat, Mark done (`doneBy` and `doneVia`), the stop of a
run, and the close of a chat. The feed takes the actor and the via from these columns, and `FeedEvent.via` gives
the via. A row from before the columns has a null via and keeps its actor.

The close of a watch that follows from another act is a close of Watch Tower: `doneBy` is `watchtower` and
`doneVia` is null. These closes are the close after the Drop or the File of the last unfiled extraction, the close
of a parent watch after the publish of its draft, and the close at the end of an ops run or a check run. The act of
the user is the Drop or the File, and the feed gives one event of the user for it.

A run that the overseer stops fails with the error "Stopped by the overseer." (`STOPPED_BY_OVERSEER`). A stop of
the user, and a stop on behalf of the user, keep the error "Stopped by the user." (`STOPPED_BY_USER`).

A request with either header cannot write the settings of a team: `POST /teams/:team/settings/versions` gives
403 ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md), Edit row).

The skill sends the headers from one shared line, `.claude/skills/oversee/api.sh`.

The marker records who acted. It is not a lock: the overseer can read the token of the user in `.env`.

Rejected:

- A separate token or a principal for each token. It needs a token store and a change to each client, and
  the overseer can still read the token of the user.

## Consequences

- `GET /feed?actor=user` and `scripts/interventions` give no event of a write of the overseer.
  `GET /feed?actor=overseer` gives them.
- The web shows "by the overseer", or "by the user, via the overseer".
- The marker does not cover the asks, the bundle versions, the ops actions and `gh pr merge`: these writes
  have no actor in the feed, or GitHub records them.
