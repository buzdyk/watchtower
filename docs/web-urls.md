# URLs of the web app

## The team is the first segment

Each page of the web app is under a team. The first segment of the path is the Linear key of the team, in lowercase: `/wt/inbox/questions`, `/ns/ops`. The routes are in `packages/web/src/App.tsx`, and the team routes are in `packages/web/src/teamRoutes.tsx`.

- The teams are the teams of `GET /runners`. `WT` is always a team, also before its first runner report.
- A lowercase key that is not in the teams after the load of `GET /runners` shows the not found page. An uppercase key (`/WT/ops`) also shows it.
- Before the load, the page of a team other than `WT` shows `Loading…`.
- After a failed first load, the page of a team other than `WT` shows the error of the load. A later good load shows the page.

The switcher in the nav lists the teams. On a list page, a pick goes to the same path under the picked team. On the page of an item, a pick goes to the Dashboard of the picked team.

## The last team of the browser

The browser keeps the last team in `localStorage`, at the key `watchtower.team`. Each page of a team of `GET /runners` writes the team after a good load of the teams. The not found page, the page of an item under a team with no runner report, and a page before a good load write nothing.

An old URL of a list goes to the last team. With no last team, it goes to `WT`. A last team that is not in the teams after the load gives `WT`. After a failed first load, the last team stays.

## The pages of items

The page of a watch, a chat, a run or an issue shows under each valid lowercase key. A watch of a team with no runner report has no other page. When the team of the URL is not the team of the item, the page goes to the same path under the team of the item.

A link to an item uses the team of the item: `/ns/watches/w1` from a page of `WT`. A link with no team for its item uses the old URL, and that URL loads the item to find its team.

## The old URLs

The old URLs have no team. Each one goes to a URL with a team:

| Old URL | Goes to |
| --- | --- |
| `/`, a list (`/inbox/questions`, `/ops?tab=stacks`, `/watches/done`, `/settings/tokens`, ...) | The same path and query under the last team |
| `/runs/:id` | The run page under the last team. That page goes to the watch or the chat of the run, under its team |
| `/settings/:team`, `/settings/:team/versions/:number` | `/:team/settings`, `/:team/settings/versions/:number` |
| `/bundles/*` | `/<last team>/settings/bundles/*` |
| `/watches/:id`, `/chats/:id` | The page under the team of the item. When the load of the item fails, the page under the last team. It shows the error. A watch ID that no watch has can be a chat ID: then the watch page goes on to the chat |
| `/issues/:key` | `/<team of the key>/issues/:key`. A key that is not an issue key shows the not found page |
