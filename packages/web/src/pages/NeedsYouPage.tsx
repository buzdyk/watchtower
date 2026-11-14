import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { CheckoutState, DiskState, InProgressWatch, IssueSyncStatus } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { NewCount } from "../components/Announce.tsx";
import { LowDisks } from "../components/DiskLine.tsx";
import { Time } from "../components/Time.tsx";
import { useOpenAsks } from "../openAsks.tsx";
import { useOpenQuestions } from "../openQuestions.tsx";
import { useOpenSightings } from "../openSightings.tsx";
import { ownerPath } from "../owner.ts";
import {
  checkoutReportOld,
  checkoutSkipped,
  claimStopped,
  diskReportOld,
  leaseOver,
  olderContract,
  opsOf,
  unreadDisks,
  usageLimited,
  usagePaused,
} from "../runnerWarnings.ts";
import { useRunners, useTeams } from "../runners.tsx";
import { topicsOf } from "../topics.ts";
import { useUnfiledExtractions } from "../unfiledExtractions.tsx";
import { useLive, useNow } from "../useLive.ts";
import { inProgressTitle } from "./WatchesPage.tsx";

// The runner syncs the issues of its team each minute while it holds the lease. A last sync older than this says that
// the copy of the issues is stale.
export const SYNC_MAX_AGE_MS = 10 * 60_000;

type Loaded<T> = { data: T | undefined; error: Error | undefined };

// The loads of one team: the checkout and the disks of its runner, and its issue sync.
type TeamLoads = { checkout: Loaded<CheckoutState>; disk: Loaded<DiskState>; sync: Loaded<IssueSyncStatus> };

// A row of the page. id: unique on the page, so the new count can tell the new rows. The new count knows each id that
// it saw, so the page gives it each id with an episode number (see useEpisodes): an id that comes back after it was
// not in the last list is a new id, and the page announces the row again. An id can also have a key of the state, for
// example the run or the start time, so that a state that ends and comes again between two loads is a new row.
type Row = { id: string; body: ReactNode };
type Item = Row & { kind: string; at: string };
type Warning = Row & { link?: string };

// The start page: the items that wait for the user, oldest first, each with a link to the one place where the user
// acts on it. Above them, warnings show only when something is wrong. The page has no answer forms.
export function NeedsYouPage() {
  const client = useClient();
  const sightings = useOpenSightings();
  const questions = useOpenQuestions();
  const extractions = useUnfiledExtractions();
  const asks = useOpenAsks();
  const watches = useLive(() => client.inProgress.list(), topicsOf("inProgress"));
  const runners = useRunners();
  const teams = useTeams();
  const now = useNow();
  const [teamLoads, setTeamLoads] = useState<Record<string, TeamLoads>>({});
  const onLoads = useCallback(
    (team: string, loads: TeamLoads) => setTeamLoads((prev) => ({ ...prev, [team]: loads })),
    [],
  );

  // The name of a watch: its issue key, or its title. A watch that is not in progress has no title here, so its name
  // is Watch: the page does not know if it has an issue. A row of a chat has no watch (ADR 0038): its name is Chat.
  const watchById = new Map(watches.data?.map((w) => [w.id, w] as const));
  const nameOf = (watchId: string | null, issue: string | null) => {
    if (issue) return issue;
    if (watchId === null) return "Chat";
    const watch = watchById.get(watchId);
    return watch ? (watch.issue ?? inProgressTitle(watch)) : "Watch";
  };

  const items: Item[] = [
    ...(questions.data ?? []).map(
      (q): Item => ({
        id: `question:${q.id}`,
        kind: "Question",
        at: q.createdAt,
        body: (
          <Link to={`/runs/${encodeURIComponent(q.runId)}`}>
            {nameOf(q.watchId, q.issue)}: {q.question}
          </Link>
        ),
      }),
    ),
    ...(asks.data ?? []).map(
      (a): Item => ({
        id: `ask:${a.id}`,
        kind: "Ask",
        at: a.createdAt,
        body: (
          <>
            <Link to={ownerPath(a) ?? "/inbox/asks"}>
              {nameOf(a.watchId, a.watchIssue)}: {a.title}
            </Link>
            {/* The page of the action is a second link, apart from the link of the watch. */}
            {a.url && (
              <>
                {" "}
                <span className="needs-meta">
                  <span aria-hidden="true">· </span>
                  <a href={a.url} target="_blank" rel="noreferrer">
                    {a.urlLabel ?? "Open the page"}
                  </a>
                </span>
              </>
            )}
          </>
        ),
      }),
    ),
    ...(sightings.data ?? []).map(
      (s): Item => ({
        id: `sighting:${s.id}`,
        kind: "Sighting",
        at: s.createdAt,
        body: (
          <Link to="/inbox/routing">
            {s.issue}: {s.issueTitle ?? "Not synced from Linear yet"}
          </Link>
        ),
      }),
    ),
    ...(extractions.data ?? []).map(
      (e): Item => ({
        id: `extraction:${e.id}`,
        kind: "Extraction",
        at: e.createdAt,
        body: (
          <>
            <Link to="/inbox/extractions">{e.title}</Link>
            {/* A watch that is not in progress has no name here. */}
            {e.watchId !== null && watchById.has(e.watchId) && (
              <>
                {" "}
                <span className="needs-meta">from {nameOf(e.watchId, null)}</span>
              </>
            )}
          </>
        ),
      }),
    ),
    ...(watches.data ?? []).filter(failed).map(
      (w): Item => ({
        id: `watch:${w.latestRun!.id}`,
        kind: "Watch",
        at: w.latestRun!.updatedAt,
        body: (
          <Link to={`/watches/${encodeURIComponent(w.id)}`}>
            {w.issue ?? inProgressTitle(w)}: Run failed
          </Link>
        ),
      }),
    ),
  ].sort((a, b) => a.at.localeCompare(b.at));

  const warnings: Warning[] = [
    ...loadWarnings([
      ["sightings", sightings],
      ["questions", questions],
      ["extractions", extractions],
      ["asks", asks],
      ["watches in progress", watches],
      ["runners", runners.live],
      ["version of the api", runners.health],
    ]),
    ...teams.flatMap((team) => syncWarnings(team, teamLoads[team]?.sync, now)),
    ...teams.flatMap((team) => runnerWarnings(team, runners, teamLoads[team], now)),
  ];

  // The page waits for the first load of each list of items, so it does not say that nothing needs the user before
  // it knows.
  const settled = (l: Loaded<unknown> | undefined) => !!l && (l.data !== undefined || l.error !== undefined);
  const loaded = [sightings, questions, extractions, asks, watches].every(settled);
  // The new count waits also for the loads of the warnings, so the page announces nothing when it opens.
  const all =
    loaded &&
    settled(runners.live) &&
    settled(runners.health) &&
    teams.every((team) => {
      const loads = teamLoads[team];
      return settled(loads?.checkout) && settled(loads?.disk) && settled(loads?.sync);
    });
  const announced = useEpisodes(all ? [...warnings, ...items] : undefined);
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Needs you
      </h1>
      {teams.map((team) => (
        <TeamLoader key={team} team={team} onLoads={onLoads} />
      ))}
      <NewCount list={announced} one="item" many="items" />
      {warnings.length > 0 && (
        <ul className="needs-warnings" aria-label="Warnings">
          {warnings.map((w) => (
            <li key={w.id} className="checkout-state checkout-warn">
              {w.link ? <Link to={w.link}>{w.body}</Link> : w.body}
            </li>
          ))}
        </ul>
      )}
      {items.length > 0 && (
        <ul className="stack needs-items" aria-label="Items">
          {items.map((item) => (
            <li key={item.id} className="row needs-item">
              <span className="needs-kind">{item.kind}</span>
              <span className="needs-body">{item.body}</span>
              <Time at={item.at} className="needs-time" />
            </li>
          ))}
        </ul>
      )}
      {/* With no row, the page also waits for the loads of the warnings: a pending load is not a load with no
          warning. */}
      {!loaded || (warnings.length + items.length === 0 && !all) ? (
        <p className="state" role="status">
          Loading…
        </p>
      ) : (
        warnings.length + items.length === 0 && <p className="state">Nothing needs you.</p>
      )}
    </section>
  );
}

// The ids of the rows, each with its episode number on the page: one more each time that the id comes back after it
// was not in the last list. The first episode has no number, the next ones end in #2, #3 and so on. The new count
// knows each id that it saw, so an id with a new number is a new row to it. The same list of ids gives the same
// numbers, so a second render of a list does not count again.
function useEpisodes(rows: readonly Row[] | undefined): { id: string }[] | undefined {
  const state = useRef({ key: "", last: new Set<string>(), count: new Map<string, number>() });
  if (!rows) return undefined;
  const ids = rows.map((r) => r.id);
  const key = ids.join("\n");
  const { current } = state;
  if (key !== current.key) {
    for (const id of ids) if (!current.last.has(id)) current.count.set(id, (current.count.get(id) ?? 0) + 1);
    current.last = new Set(ids);
    current.key = key;
  }
  return ids.map((id) => {
    const n = current.count.get(id) ?? 1;
    return { id: n > 1 ? `${id}#${n}` : id };
  });
}

// A watch in progress whose latest run failed: the user starts a new run or ends the watch on its page.
const failed = (w: InProgressWatch) => w.latestRun?.status === "failed";

// The loads of one team. The list of the teams can change, and each team has its own loads, so each team has a
// component. It shows nothing and gives its loads to the page.
function TeamLoader({ team, onLoads }: { team: string; onLoads: (team: string, loads: TeamLoads) => void }) {
  const client = useClient();
  const checkout = useLive(() => client.checkout.get({ team }), topicsOf("checkout"));
  const disk = useLive(() => client.disk.get({ team }), topicsOf("disk"));
  const sync = useLive(() => client.issues.syncStatus({ team }), topicsOf("syncStatus"));
  useEffect(() => {
    onLoads(team, {
      checkout: { data: checkout.data, error: checkout.error },
      disk: { data: disk.data, error: disk.error },
      sync: { data: sync.data, error: sync.error },
    });
  }, [team, onLoads, checkout.data, checkout.error, disk.data, disk.error, sync.data, sync.error]);
  return null;
}

// A warning for each load that failed. The page keeps the items of the last load.
function loadWarnings(loads: [string, Loaded<unknown>][]): Warning[] {
  return loads.flatMap(([part, { error }]) => (error ? [{ id: `load:${part}`, body: `Could not load the ${part}.` }] : []));
}

// The issue sync of the team: none yet, or a last sync too old.
function syncWarnings(team: string, sync: Loaded<IssueSyncStatus> | undefined, now: number): Warning[] {
  if (!sync) return [];
  const out: Warning[] = [];
  if (sync.error) out.push({ id: `load:sync:${team}`, body: `Could not load the issue sync of ${team}.` });
  if (!sync.data) return out;
  const at = sync.data.lastSyncAt;
  if (!at) out.push({ id: `sync:${team}:none`, body: `Issue sync of ${team}: no sync yet.` });
  // After a failed load, the last sync can be old only because the time is old. Then the page does not warn of it.
  else if (!sync.error && now - Date.parse(at) > SYNC_MAX_AGE_MS)
    out.push({
      id: `sync:${team}:${at}`,
      body: (
        <>
          Issue sync of {team}: last <Time at={at} />.
        </>
      ),
    });
  return out;
}

// The warnings of the runner row of the team, in the cases where the lines of the row warn. Each links to the Ops
// page of the team. As in the lines, a report that is old after a failed load does not blame the runner.
function runnerWarnings(
  team: string,
  { live, contract }: ReturnType<typeof useRunners>,
  loads: TeamLoads | undefined,
  now: number,
): Warning[] {
  const out: Warning[] = [];
  // since: the key of the time of the state, when the state has one.
  const warn = (kind: string, body: ReactNode, since?: string) =>
    out.push({
      id: since === undefined ? `${kind}:${team}` : `${kind}:${team}:${since}`,
      link: opsOf(team),
      body: (
        <>
          {team}: {body}
        </>
      ),
    });
  if (live.data) {
    const runner = live.data.find((r) => r.team === team);
    if (!live.error && leaseOver(runner, now))
      warn("lease", "No runner holds the lease.");
    const report = runner?.report;
    if (olderContract(runner, contract))
      warn("contract", "The runner has an older contract and claims no run.", report!.contract!);
    if (claimStopped(report))
      warn("claim", `The runner stopped claiming runs: ${report!.claimStop!.reason}.`, report!.claimStop!.since);
    if (usageLimited(report))
      warn(
        "usage",
        usagePaused(report, now) ? (
          <>
            The runner is paused at a Claude usage limit. Resets <Time at={report!.usageLimit!.resetsAt} />.
          </>
        ) : (
          <>
            The Claude usage limit was due to reset. Reset <Time at={report!.usageLimit!.resetsAt} />.
          </>
        ),
        report!.usageLimit!.since,
      );
  }
  const checkout = loads?.checkout;
  if (checkout?.error) out.push({ id: `load:checkout:${team}`, body: `Could not load the checkout of ${team}.` });
  if (checkout?.data) {
    const { report } = checkout.data;
    if (!report || checkoutReportOld(report, now)) {
      if (!checkout.error) warn("checkout-old", "No checkout report from the runner.", report?.reportedAt ?? "none");
    } else if (checkoutSkipped(report)) warn("checkout-skipped", `Checkout not updated: ${report.reason}.`);
  }
  const disk = loads?.disk;
  if (disk?.error) out.push({ id: `load:disk:${team}`, body: `Could not load the disks of ${team}.` });
  if (disk?.data) {
    const { report } = disk.data;
    if (!report || diskReportOld(report, now)) {
      if (!disk.error) warn("disk-old", "No disk report from the runner.", report?.reportedAt ?? "none");
    } else {
      if (report.held)
        warn(
          "disk-held",
          <>
            No run starts: <LowDisks report={report} />.
          </>,
        );
      const unread = unreadDisks(report);
      if (unread.length > 0)
        warn(
          "disk-unread",
          <>
            The runner could not read{" "}
            {unread.map((d, i) => (
              <Fragment key={d.path}>
                {i > 0 && " and "}
                <code>{d.path}</code> ({d.error ?? "unknown error"})
              </Fragment>
            ))}
            .
          </>,
        );
    }
  }
  return out;
}
