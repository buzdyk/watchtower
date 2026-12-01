# Team tokens

The api issues a token for each team (WT-989, [ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md), Tokens row). A team token carries only the team key. The runner reads the GitHub repo from the `origin` of the checkout of the project that it starts in ([runner.md](runner.md#the-team-and-the-repo-with-a-team-token)). A request with a team token acts only for the team of its token. A token is of a team with a row in the `teams` table: a person makes the team first ([The teams](#the-teams)). The web proxy and the `WT` runner use the global `WATCHTOWER_TOKEN` of the api.

## Format

A team token is `wtp.<payload>.<secret>`.

- `<payload>`: base64url, with no padding, of the JSON `{"v":1,"team":"NS"}`. A runner reads the team from it with no call: `readTeamToken` of the contract (`packages/contract/src/team-token.ts`). A token from before the team-only tokens also has `"repo":"owner/name"` in its payload. It still passes, and the runner ignores its repo.
- `<secret>`: 32 random bytes, base64url.

The api stores only the sha256 of the whole token, in `team_tokens.token_hash`. A change of the payload gives another hash, so the api refuses the token. Only the answer of `POST /team-tokens` has the token. A lost token cannot be read again: revoke it and make a new one.

## Routes

| Route | Body | Answer |
| -- | -- | -- |
| `POST /team-tokens` | `TeamTokenCreate`: `{ team }`. The api drops a `repo` of an older client | 201 `TeamTokenCreated`: the row and the token. `repo` is null. 400 `no team <T>` for a team with no row |
| `GET /team-tokens` | | 200 `TeamToken[]`, newest first, with no token. `repo` is null, except for a token from before the team-only tokens |
| `DELETE /team-tokens/:id` | | 200 `TeamToken` with `revokedAt`. A second DELETE gives the same row. 404 for an unknown ID |
| `GET /token` | | 200 `TokenSelf`: the team of the token of the request |

The client calls are `teamTokens.list` and `token.self` of `createClient`, and `create` and `revoke` of `createTokenWriter`. Only the web app uses `createTokenWriter`: the runner builds the tools of the runs from `createClient`, so a run cannot make or revoke a team token.

## The teams

The teams of the api are the rows of the `teams` table (WT-1150, [ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md)). A person makes a team in the web app, on the settings page. The runner does not make it.

| Route | Body | Answer |
| -- | -- | -- |
| `GET /teams` | | 200 `TeamRow[]`: `{ team, createdAt }`, in the order of team. A team token gets only the row of its team |
| `POST /teams` | `TeamCreate`: `{ team }` | 201 `TeamRow`. 409 `team <T> exists` for a key with a row. 400 for a key that is not a team key |
| `DELETE /teams/:team` | | 200 `TeamDeleted`. It also removes the row, in the same transaction. A row counts in the 404 check, so a team with only a row deletes. 400 for `WT` |

The client calls are `teams.list` of `createClient`, and `create` and `delete` of `createTeamWriter`. Only the web app uses `createTeamWriter`.

A write for a team with no row gets 400 `no team <T>`: `POST /team-tokens`, `POST /teams/:team/settings/versions`, `PUT /teams/:team/bundle`, `PUT /runner` and `PUT /runner/lease`. `requireTeamRow` of `packages/api/src/routes/teams.ts` does the check, in the transaction of the write. The drain, the checkout, the disk, the stacks and the issue sync writes have no check. The migration of the table made a row for `WT`, and for each team of a runner report (also a row of only a lease), of a token that is not revoked, of a settings version and of a bundle. A new watch or a new chat still needs a runner report of the team (`requireRunnerTeam`).

## Auth

| Request | Result |
| -- | -- |
| The global token, or no token when the api has none | passes the auth on each route |
| A team token that is stored and not revoked | passes the auth, and the request has the team of the token |
| A team token that is revoked, not stored, or with a changed payload | 401, also when the api has no global token |
| A team token on a route of the list below (`?team=` or the team in the body), with another team | 403 `the token is for team <T>` |
| A team token on such a route with no team | the team of the token |
| A team token on `/team-tokens` | 403: only the global token makes and revokes tokens |
| A team token on `POST /teams` or `DELETE /teams/:team` | 403: only the global token makes and deletes a team |
| `POST /teams` or `DELETE /teams/:team` with `X-Watchtower-Actor`, with or without `X-Watchtower-On-Behalf` | 403 `only a person makes a team`, `only a person deletes a team` |
| A team token on `/teams/:team/...` (`bundle`, `settings...`, `health`) with another team in the path | 403 `the token is for team <T>` |
| A team token on `PUT /issues` with an issue whose `team` is another team | 403 `the token is for team <T>`, and no row changes. The key prefix is not checked. A `previousKeys` of another team passes: the issue moved in. A key whose row is of another team moves to the team of the token (a takeover) |
| A team token on `POST /issues/remove` with another team | 403 `the token is for team <T>`. A key whose row is of another team is skipped, with no 403 |
| A team token on `PUT /issues/blockers` with a blocked issue whose row is of another team | 403 `the token is for team <T>`, and no row changes. A blocker of another team, and a blocked issue with no row, pass |
| A team token on `POST /watches` on an issue whose row is of another team | 403 `the token is for team <T>`. With no row, the watch is of the team of the token |
| A team token on `POST /bundles` or `POST /bundles/:name/versions` | 403 `only the global token writes bundles`. The reads of `/bundles` pass |
| `POST` or `DELETE /team-tokens` with `X-Watchtower-Actor`, with or without `X-Watchtower-On-Behalf` ([ADR 0040](adrs/0040-the-overseer-marks-its-writes.md)) | 403 `only a person makes and revokes tokens` |
| `GET /team-tokens` with the headers of the overseer | 200, as with no headers |
| `GET /token` with a team token | `{ team }` of the token |
| `GET /token` with the global token | `{ team: null }` |
| `GET /health` | no token |

A bearer value that starts with `wtp.` is a team token: the api looks up its hash. Any other value goes to the compare with the global token, in constant time.

The routes that take a team are the routes of `TeamCalls` in `packages/runner/src/team.ts` (runner, supervisor, checkout, disk, stacks, the claim and the lists of the runs, wakeups, the issue sync, the pending lists of the extractions and the chats, the unpublished releases and the waiting checks), `POST /issues/remove`, `POST /watches` (the team of the row of the issue, else the team of the request), `POST /chats`, `POST /ops` and `GET /ops`. `tokenTeamOf` and `teamQuery` of `packages/api/src/http.ts` do the check.

The lists also take the team of the token (WT-1018): `GET /watches`, `/chats`, `/questions`, `/extractions`, `/sightings`, `/sightings/hints/pending`, `/in-progress`, `/done`, `/feed`, `/asks`, `/issues`, `/issues/titles`, `/reviews`, `/metrics/prs`, `/metrics/jev`, and (WT-1016) `/releases`, `/usage/prs` and `/checks/waiting`. With a team token, a list with no `team` query gives only the rows of the team of the token, and `?team=` of another team gives 403. `GET /metrics/*` with no team gives the metrics of the team of the token. The global token still needs a team there (400). `GET /sightings/hints/pending` gives only the sightings of the team. The team of an issue is the team of its row (`issues.team`), and the team of a sighting is its own `team` (WT-1076): the lists do not read the prefix of a key. `GET /reviews` gives only the review rounds whose reviewer run is of a watch or a chat of the team, and the rounds on the PR of a watch of the team: the `repo` and the `pr` of the round give `https://github.com/<repo>/pull/<pr>`, the `prUrl` of the watch, with no regard to letter case. So the runner of the team also reads a round that a run of another team opened on its PR. The merge check reads the newest round of the PR, and holds the merge when the reviewer run of that round is of another watch. The read of the commits after the newest round also reads it. `GET /releases` (also with `?unpublished=1`) gives only the releases of the team: the `team` of the release, which is the team of the watch of its run. `GET /usage/prs` and `GET /checks/waiting` give only the rows of the watches of the team. Only the runner of `WT` records release checks (`CHECKS_TEAM` in `packages/runner/src/team.ts`, [ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md)), so a token of another team gets an empty list of `/checks/waiting`, not a 403. The runner sends its team on `GET /releases?unpublished=1` and `GET /checks/waiting` (`TeamCalls`). `GET /issues/:key` gives 404 for a key with no row, and 403 for a row of another team.

`GET /runners` gives a team token the whole `RunnerState` only of its team, and only `{ team }` (`RunnerTeam`) of each other team with a runner report. The runner reads only the team keys from it, for `record_extraction`. `isRunnerState` of the contract tells the two apart. A runner with a team token and a contract from before this change cannot parse this `GET /runners`. Until that runner updates, `record_extraction` offers only the team of the runner.

`GET /events` stays open to a team token: the stream has only the names of the tables that changed, and no rows. The runner reads it.

The routes with the team in their path (`/teams/:team/...`) check it with `pathTeamOf` of `packages/api/src/http.ts`. `PUT /issues` checks the team of each issue, `POST /issues/remove` checks its team, and `PUT /issues/blockers` checks the row team of the blocked issue of each relation, before any write.

## The team of a row

A route that reads or changes a row by its ID checks the team of the row against a team token (WT-1017), for example `PATCH /runs/:id`, `POST /wakeups/:id/ack`, `POST /questions/:id/answer` and `/drafts/:root/...`. The routes by ID are the routes of `/runs`, `/watches`, `/chats`, `/questions`, `/wakeups`, `/reviews`, `/findings`, `/reply-rounds`, `/replies`, `/asks`, `/checks`, `/extractions`, `/sightings`, `/releases`, `/drafts` and `/exchanges`. The check reads the path that the router matches (`c.req.path`), and decodes the ID as the route does. A write with a run ID in its body checks the team of the run: `POST /questions`, `/questions/decisions`, `/asks`, `/checks`, `/extractions`, `/searches` and `/reviews`, the `authorRunId` of `POST /findings/:id/answers`, and each write of `/drafts/:root` with a `runId` (`POST /drafts/:root`, `PUT` and `DELETE /drafts/:root/docs/:ref`, `POST /drafts/:root/docs/:ref/publish` and `POST /drafts/:root/publish/fail`, `/read` and `/done`). `POST /runs` checks the team of the watch of its `watchId`. `rowTeams` of `packages/api/src/row-team.ts` gives the team of a row:

| Row | Team |
| -- | -- |
| run | the team of its watch or its chat |
| watch, chat | its `team` |
| question, ask, check, search, suggestion, release, reply round | the team of its run |
| wakeup | the team of its run. A file-extraction wakeup: the teams of its extraction |
| reply | the team of its reply round |
| exchange | the team of its run |
| review | the team of its reviewer run |
| finding | the team of its review |
| draft (`/drafts/:root`) | the team of its run. Before the draft exists: the team of the row of the root key, and no team with no row |
| sighting | its `team`: the team of the row of its issue when it opened |
| extraction | the team of its run (the owner), or its `team` (the target): each of the two passes |

| Request with a team token | Result |
| -- | -- |
| A route by ID, and the row is of the token team | as before |
| A route by ID, and the row is of another team | 403 `the token is for team <T>`, no change |
| A route by ID with an unknown ID | 404, as before |
| A run ID or a watch ID in the body of a row of another team | 403, no row written |
| A repeat of a tool call (`toolCallId`) of a row of another team | 403 |
| The global token | as before |

The create of an extraction checks only the team of the run: the run makes the extraction, not the target team.

## Make a token

In the web app: Settings → Tokens (`/<team>/settings/tokens`, for example `/wt/settings/tokens`), the third tab after Runner and Bundles. The web proxy sends the global token, so the routes of `/team-tokens` work from the page.

- Give the team key, then click Make token. The form has only the Team key field. The api checks the team, and the page shows its 400 under the form.
- When the make gets no answer in time, an answer that does not parse or a 5xx, the api can still have made the token. The error under the form then says to revoke the new token of that team in the list, then make the token again.
- A box shows the token once, with a Copy button: "Copy it now. Watch Tower does not show it again." The box stays until the user closes it, leaves the page, or the list shows the token revoked. A reload does not show it.
- The list has one row for each token, newest first: the team, the time of the make, and the time of the revoke or a Revoke button.
- Revoke asks first ("The runner with this token stops at its next call."), then sends `DELETE /team-tokens/:id`. The row shows the time of the revoke.

The form takes `WT` too. The `WT` runner keeps the global token.

With curl and the global token:

```sh
curl -sS -X POST "$API/team-tokens" -H "authorization: Bearer $WATCHTOWER_TOKEN" \
  -H 'content-type: application/json' -d '{"team":"NS"}'
```

The answer has the token. The runner of a project uses it as its `WATCHTOWER_TOKEN`.
