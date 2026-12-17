# 0040. The overseer marks its writes

> [ADR 0043](0043-watch-tower-has-no-release-checks.md) removes the check run that this ADR names.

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
run, the cancel of a queued run, and the close of a chat. The feed takes the actor and the via from these columns,
and `FeedEvent.via` gives the via.

The close of a watch that follows from another act is a close of Watch Tower: `doneBy` is `watchtower` and
`doneVia` is null. These closes are the close after the Drop or the File of the last unfiled extraction, the close
of a parent watch after the publish of its draft, and the close at the end of an ops run or a check run. For a
close after a Drop or a File, the feed gives one event for that act, with its writer. A close of this kind that the
api wrote before this rule keeps its `doneBy` (the user, the overseer or null): no migration changes it. The feed
gives such a close that is not at the end of an ops run or a check run the event Mark done of that actor, or of the
user for a null `doneBy`.

The end of a watch whose issue left its team (`endWatchesOf`,
[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md)) has the writer Watch Tower: `doneBy`
and the `stoppedBy` of each run that it stops get the actor `watchtower` and a null via, and the watch gets the
`doneReason` `left-team`. The feed does not give this end to the user.

A row from before the columns has a null via and keeps its actor. Exception: migration
`20261115023315_watch_done_reason` writes the actor `watchtower` into each past end of an issue that left its team
that it can find. A run that failed with "The issue left the team of the watch." gets `stoppedBy` `watchtower`. A watch
whose `doneAt` is at most a minute after the stop of such a run gets `doneBy` `watchtower` and the `doneReason`
`left-team`. A past end that stopped no run keeps the actor `user`.

A run that the overseer stops fails with the error "Stopped by the overseer." (`STOPPED_BY_OVERSEER`). A stop of
the user, and a stop on behalf of the user, keep the error "Stopped by the user." (`STOPPED_BY_USER`). A queued run
that the overseer cancels fails with the error "Canceled by the overseer." (`CANCELED_BY_OVERSEER`). A cancel of the
user, and a cancel on behalf of the user, keep the error "Canceled by the user." (`CANCELED_BY_USER`).

A request with either header cannot write the settings of a team: `POST /teams/:team/settings/versions` gives
403 ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md), Edit row).
The make of a team (`POST /teams`), the make and the revoke of a team token and `DELETE /teams/:team` also give 403 with either header
([ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md), Tokens and Delete of a team rows).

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
