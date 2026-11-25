# Events

The api sends the changes of the store as a stream. The web app and the runner read the stream, so they load new data at once.

## GET /events in the api

The api sends the changes of the store at `GET /events`, a stream of server-sent events. It needs the token, as each route. The first event of each connection is `ready`.

After the commit of each transaction that inserts, updates or deletes rows, the stream gets one `change` event for each table of the transaction. The table is its topic, for example `{"topic":"questions"}`. The event does not hold the rows: the client loads them through the routes it uses. A rolled-back transaction sends no event. A statement that changes no row also sends no event, for example a claim with no queued run.

A `ping` event comes each 15 s, so a proxy does not close the stream, and a client knows a dead stream when no event comes. The ping is an event with data, not a comment: an `EventSource` does not see a comment. `EVENT_PING_MS` in `@watchtower/contract` gives the interval. The topics are `CHANGE_TOPICS` in `@watchtower/contract`. The triggers of each table call `pg_notify('watchtower_changes', <table>)`: see [migrations.md](migrations.md) for a new table.

The api listens on one connection of its own, outside its pool. When that connection drops, the api connects again and sends `ready` on each open stream, so each client loads all its data again. When the api shuts down, it ends each open stream, and `GET /events` answers 503.

## The stream in the web app

The web app opens one stream of `/events` for all its tabs, through the proxy of the web app at `/_api/events`. The proxy adds the token: an `EventSource` cannot send a header. A `SharedWorker` holds the stream and sends its events to each tab, because a browser opens a maximum of 6 HTTP/1.1 connections to a host for all its tabs. A browser with no `SharedWorker`, for example Chrome on Android, opens one stream in each tab. A tab also opens its own stream when the worker fails.

A view loads once when it shows, then again on `ready`, on an error of the stream, and on a change of a table that it reads. A view that had no load for 60 s loads again: this load is the fallback for a change that the stream loses. The changes of a transaction come as one signal, so a view loads once for them. When the browser closes the stream, for example after a 502 while the api is down, the web app opens a new one after 5 s. The connection to the proxy can stay open after the api stops, with no error. Thus a stream with no event for 30 s, which is two pings, is dead: the web app closes it, sends lost, and opens a new one after 5 s. A `ping` is not a signal: a view does not load on it, and it does not change the sign.

The web app shows the state of the stream as a dot and a word in a status region, so a screen reader reads a change. The sign is in the top bar on a phone, and in the head of the side menu on a wider screen. The stream of the worker and the stream of the tab give the same sign. A tab that shows again from the cache of the browser opens a new stream, and shows Reconnecting until `ready`.

"Live": `ready` came, and no error since. An open stream stays Live with no new `ready`. "Reconnecting": an error, no event for 30 s, or the wait of 5 s before a new stream, and also before the first `ready`. "Offline": the browser is offline, or no `ready` came in the 30 s after the page opened or after the first error. When the sign is Live, a hover shows the time of the last `ready` or `change`. Otherwise, a hover shows the time the sign left Live, or the time the page opened before the first `ready`.

`READS` in `packages/web/src/topics.ts` gives the tables of each read of the api. A new read, or a route that reads a new table, changes it.

## The stream in the runner

The runner also reads `/events`, with the token. Its loop claims runs and resumes the pending wakeups at once on `ready`, and on a change of `runs` or `wakeups`. A change during a pass starts the next pass at once. With no change, it passes again after 30 s: the poll is the fallback for a change that the stream loses. On a change of `team_settings_versions` and on each `ready`, the runner reads the settings of its team again ([runner.md](runner.md#the-settings-of-the-team)).

When the stream ends or fails, the runner connects again after 1 s, doubled after each failure in a row, up to 30 s. The runner skips a `ping` event, but a ping is data. A connection with no data for 45 s, which is three pings, is dead, and the runner connects again.
