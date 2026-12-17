# URLs of the web app

## The team is the first segment

Each page of the web app is under a team. The first segment of the path holds the key of the Watch Tower team, in lowercase: `/wt/inbox/questions`, `/ns/ops`. It is not the Linear key: team `NS` can sync the issues of Linear team `DEV`, so `/ns/issues/DEV-4` is the page of an issue of `NS`. The routes are in `packages/web/src/App.tsx`, and the team routes are in `packages/web/src/teamRoutes.tsx`.

- The teams are the rows of `GET /teams`, live on the topic `teams` (WT-1150). A team with no runner report is a team too. `WT` is always a team: first when the list does not have it.
- A lowercase key that is not in the teams after the load of `GET /teams` shows the not found page. The pages of items are the exception: see below. An uppercase key (`/WT/ops`) also shows the not found page.
- Before the load, the page of a team other than `WT` shows the placeholder strip of a load (`LoadStrip`). The strip shows after 150 ms, and a screen reader reads `Loading…`.
- After a failed first load, the page of a team other than `WT` shows the error of the load. A later good load shows the page.

The Dashboard of a team is at `/:team/dashboard`. The path `/:team` goes to it, with the query and the hash. The Dashboard has its own path because a static segment of an old URL wins over `:team`: for a team `OPS`, `/ops` is the old URL of the Ops page, but `/ops/dashboard` is the Dashboard of `OPS`.

The switcher in the nav is a button that opens a modal dialog, "Teams", with one link for each row of `GET /teams`. The focus goes to the link of the team of the pages, and Tab stays in the dialog. Escape, Close or a click on the backdrop closes the dialog, and the focus goes back to the button. A pick closes the dialog, and in the mobile nav also the menu. On a list page, a pick goes to the same path under the picked team. On the page of an item, a pick goes to the Dashboard of the picked team.

Each team of the dialog is a link with a dot for the state of its runner. A team of `GET /teams` that `GET /runners` does not list, after a good load of `GET /runners`, shows "no runner yet" in place of the state, and an empty dot. It is not a stopped runner. The states of the dot:

- online: it holds the lease.
- stopped: a released or expired lease, or no report. Also the team of the page of an item with no row in `GET /teams`, for example a watch of a deleted team.
- contract stop: it holds the lease, but its contract is not the contract of the api.
- unknown: before the load of `GET /runners`, and after a failed load. Also when the runner reports a contract and the contract of `GET /health` is unknown, unless its claim stop is a contract stop.

Each state also has a shape, so that the color is not the only sign of the state: a solid dot for online, a ring for stopped, a square for a contract stop and a dashed ring for unknown.

Another team also shows the count of its questions that wait, from one load of `GET /questions?waits=true` with no team. Before that load and after a failed load, the name of the link says that the count of the questions is unknown. After a failed load, the link shows the failed mark and no count. The link of the team of the pages stays on the page.

The dialog of the switcher is closed when the page loads. The button of the switcher shows the team of the pages, then a summary of the other teams: the total of their open questions as a count, and a ring when the runner of another team is not online. The name of the button has both, for example "Team WT. 2 open questions and 1 stopped runner in other teams". A team with no runner report does not count as a stopped runner. With no open question in the other teams and each other runner online, the button shows only the team. Before a load and after a failed load, the summary has no part of that load.

The dots and the counts of the switcher are the only signals of one team on the pages of another team. The Questions count of the nav, the title of the page and the notifications count only the questions of the team of the pages (see [The lists of a team](#the-lists-of-a-team)).

## The lists of a team

Each list page and each count of the nav load only the items of the team of the URL, through the `team` filter of the api. So no page of `/wt/...` lists an item of `NS`, and the reverse.

- The counts of the nav: the open sightings, the questions that wait, the unfiled extractions, the open asks, the open watches of each stage and the open chats. The title of the browser tab and the notifications count the questions of the team only.
- The pages: the Dashboard, Routing, Questions, Extractions, Asks, Events, Process, the stages of the watches, Done, Chats and Metrics. Extractions lists the extractions by the team that they file into (`extraction.team`), also from a watch of another team.
- Settings, Bundles, Ops, Metrics and the start of a chat use the team of the URL, with no team picker. The Bundles page lists each bundle, but its team table has only the row of the team of the URL.
- Each team has its releases (the Releases tab of Ops, `GET /releases?team`), its release checks and their check runs (the Checks tab of a watch). In a team other than `WT`, the Commands tab of Ops has only the `runner` action.

A change of the team mounts the page again, so its filters and its pages of rows start again. Before the first load of `GET /teams`, the nav of a page of a team other than `WT` already has the team of the URL, so the counts do not load the items of the last team.

## The last team of the browser

The browser keeps the last team in `localStorage`, at the key `watchtower.team`. Each page of a team of `GET /teams` writes the team after a good load of the teams. The not found page, the page of an item under a team with no row, and a page before a good load write nothing.

An old URL of a list goes to the last team. With no last team, it goes to `WT`. A last team that is not in the teams after the load gives `WT`. After a failed first load, the last team stays.

## The pages of items

The page of a watch, a chat, a run or an issue shows under each valid lowercase key. A watch of a deleted team has no other page. When the team of the URL is not the team of the item, the page goes to the same path under the team of the item.

The team of an item is the `team` of its row, never the prefix of an issue key. The issue page loads the row of the issue (`GET /issues/:key`), and goes to the page under the team of the row when the row is of another team: `/wt/issues/DEV-4` goes to `/ns/issues/DEV-4`. With no row (404), or when the load fails, the issue page stays under the team of the URL. The page does not use the titles for this: the titles are empty until their load succeeds.

A link to an item uses the team of the item: `/ns/watches/w1` from a page of `WT`. A link to an issue uses the team of its row in the titles. A link with no team for its item uses the old URL (`/watches/w1`, `/issues/DEV-4`), and that URL loads the item to find its team. These links have no team:

- A link to an issue with no row in the titles, or before the titles load.
- A link to the watch or the chat of a row with no team: an ask, a feed event, a merged PR on the Metrics page, a stack run or the last op on the Ops page.

A running run in a runner row, or in the drain line of the Ops page, links under the team of the runner row or of the drain: the runner claims only the runs of its team.

## The settings of a team

The settings of a team (`/:team/settings`), a version of them (`/:team/settings/versions/:number`), and the lists under the settings (`/:team/settings/tokens`, `/:team/settings/bundles`) show for each team of `GET /teams`, also before the first runner report of the team: the switcher goes to them. A key that is not in the teams shows the not found page. The settings page has no team picker: the URL gives the team.

The settings page of each team has a New team section. The person types the key of a new team, and the page sends `POST /teams`. After the 201, the row goes into the teams, and the page goes to the settings of the new team (`/:team/settings`). Then the person writes its settings, makes its token on the Tokens tab, and sets its bundle. A 409 (a key with a row) or a 400 (a key that is not a team key) shows the message of the API under the form. The Team field of the Tokens tab picks from the teams of `GET /teams`, and has no free text.

The settings page of a team that is not `WT` has a Delete team section. The person types the team key, and the page sends `DELETE /teams/:team`. After the delete, the page loads the teams of `GET /teams` again and goes to the Dashboard of the last team in `localStorage`, or of `WT` when the last team is the deleted team. The delete first ends the live work of the team: its open watches end, its active runs stop, its open chats close, and its unfiled extractions are dropped ([ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md)). A 4xx shows the message of the API under the button.

## The old URLs

The old URLs have no team. Each one goes to a URL with a team, except an issue key that is not valid. The page of an old URL has the nav of the last team: the first segment of an old URL (`/issues/-1`, `/watches/w1`) is not a team.

| Old URL | Goes to |
| --- | --- |
| `/` | `/<last team>/dashboard` |
| A list (`/inbox/questions`, `/ops?tab=stacks`, `/watches/done`, `/settings/tokens`, ...) | The same path and query under the last team |
| `/runs/:id` | The run page under the last team. That page goes to the watch or the chat of the run, under its team |
| `/settings/:team`, `/settings/:team/versions/:number` | `/:team/settings`, `/:team/settings/versions/:number` |
| `/bundles/*` | `/<last team>/settings/bundles/*` |
| `/watches/:id`, `/chats/:id` | The page under the team of the item. When the load of the item fails, the page under the last team. It shows the error. A watch ID that no watch has can be a chat ID: then the watch page goes on to the chat |
| `/issues/:key` | Loads `GET /issues/:key`, then `/<team of the row>/issues/:key`. With no row (404) or a failed load, `/<last team>/issues/:key`. A key that is not an issue key shows the not found page |
| A URL with a team in the query, from the old team pickers of Ops and Metrics (`/wt/ops?team=NS&tab=commands`, `/wt/metrics?team=NS`, `/ops?team=NS`) | The same path and query under the team of the query, with no team in the query: `/ns/ops?tab=commands`. The key can be in lowercase. A team that is not in the teams after the load of `GET /teams`, or after a failed first load, goes to the same URL with no team in the query |
