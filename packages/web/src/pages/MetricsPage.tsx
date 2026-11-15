import { useId, type KeyboardEvent, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { type MetricsPr, METRICS_DEFAULT_DAYS } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { PrLink } from "../components/PrLink.tsx";
import { byDay, byKind, type Group, groupsOf, MIXED, NONE, type PrStats, reworkTotals, runTotals, spread, type Spread } from "../metrics.ts";
import { MAIN_TEAM, pickerTeams, useTeams } from "../runners.tsx";
import { formatMs } from "../time.ts";
import { shortTokens } from "../usage.ts";
import { useLive } from "../useLive.ts";

const TABS = [
  { key: "time", label: "Time" },
  { key: "cost", label: "Cost" },
  { key: "rework", label: "Rework" },
] as const;
type Tab = (typeof TABS)[number]["key"];

const DAY_MS = 24 * 60 * 60 * 1000;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// The range is in the URL (?from=2026-11-01&to=2026-11-15), as days in UTC, both included. With no from, the range
// starts METRICS_DEFAULT_DAYS days before to. With no to, it ends today.
function rangeOf(params: URLSearchParams, now = Date.now()) {
  const to = DAY.test(params.get("to") ?? "") ? params.get("to")! : dayOf(now);
  const from = DAY.test(params.get("from") ?? "") ? params.get("from")! : dayOf(Date.parse(to) - METRICS_DEFAULT_DAYS * DAY_MS);
  return { from, to };
}

export const ESTIMATE_TITLE = "An estimate: the span of a resumed run includes the waits between its turns";

// The mark of a time that includes the span of a resumed run.
function Estimate({ on, children }: { on: boolean; children: ReactNode }) {
  return on ? (
    <>
      <span className="metrics-estimate" title={ESTIMATE_TITLE} aria-label="estimate">
        ≈
      </span>
      {children}
    </>
  ) : (
    <>{children}</>
  );
}

const ms = (value: number | null) => (value === null ? "–" : formatMs(value));
const spreadText = (s: Spread) => `${ms(s.p50)} / ${ms(s.p90)}`;
const usd = (value: number) => `$${value.toFixed(2)}`;
const plural = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;

const groupTitle = (key: string) =>
  key === MIXED ? "mixed: runs of two or more versions" : key === NONE ? "none: no bundle version" : key;

// The time to merge, the cost and the rework of the merged PRs, grouped by bundle version (WT-931). The api gives the PRs and their
// runs. The page makes the groups, the days and the p50 and the p90.
export function MetricsPage() {
  const id = useId();
  const [params, setParams] = useSearchParams();
  const teams = useTeams();
  const named = params.get("team");
  const team = named && teams.includes(named) ? named : MAIN_TEAM;
  const { from, to } = rangeOf(params);
  const tab: Tab = TABS.find((t) => t.key === params.get("tab"))?.key ?? "time";
  const set = (key: string, value: string | null) =>
    setParams(
      (was) => {
        const next = new URLSearchParams(was);
        if (value === null) next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace: true },
    );
  const selectTab = (next: Tab) => {
    set("tab", next === "time" ? null : next);
    document.getElementById(`${id}-${next}-tab`)?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const at = TABS.findIndex((t) => t.key === tab) + (event.key === "ArrowRight" ? 1 : -1);
    selectTab(TABS[(at + TABS.length) % TABS.length]!.key);
  };
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Metrics
      </h1>
      <div className="metrics-filters">
        {teams.length > 1 && (
          <div className="field">
            <label htmlFor={`${id}-team`}>Team</label>
            <select id={`${id}-team`} value={team} onChange={(e) => set("team", e.target.value === MAIN_TEAM ? null : e.target.value)}>
              {pickerTeams(teams).map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="field">
          <label htmlFor={`${id}-from`}>Merged from</label>
          <input id={`${id}-from`} type="date" value={from} max={to} onChange={(e) => e.target.value && set("from", e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={`${id}-to`}>to</label>
          <input id={`${id}-to`} type="date" value={to} min={from} onChange={(e) => e.target.value && set("to", e.target.value)} />
        </div>
      </div>
      <div className="tabs" role="tablist" aria-label="Metrics" onKeyDown={onKeyDown}>
        {TABS.map((t) => (
          <button
            key={t.key}
            id={`${id}-${t.key}-tab`}
            type="button"
            role="tab"
            className="tab"
            aria-selected={tab === t.key}
            aria-controls={`${id}-panel`}
            tabIndex={tab === t.key ? 0 : -1}
            onClick={() => tab !== t.key && selectTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${tab}-tab`}>
        {/* A new body for each range, so that each load is of that range. */}
        <MetricsBody key={`${team}|${from}|${to}`} team={team} from={from} to={to} tab={tab} />
      </div>
    </section>
  );
}

function MetricsBody({ team, from, to, tab }: { team: string; from: string; to: string; tab: Tab }) {
  const client = useClient();
  const live = useLive(() => client.metrics.prs({ team, from: `${from}T00:00:00.000Z`, to: `${to}T23:59:59.999Z` }));
  if (live.error && !live.data)
    return (
      <p className="state state-error" role="alert">
        Could not load the metrics: {live.error.message}
      </p>
    );
  if (!live.data)
    return (
      <p className="state" role="status">
        Loading…
      </p>
    );
  return <Groups prs={live.data} tab={tab} />;
}

function Groups({ prs, tab }: { prs: MetricsPr[]; tab: Tab }) {
  if (prs.length === 0) return <p className="state">No PR merged in this range.</p>;
  const groups = groupsOf(prs);
  return (
    <>
      <p className="metrics-note">
        {plural(prs.length, "merged PR", "merged PRs")}. Each run counts in the group of its bundle version. The totals of a PR count in
        the group of the version of all its runs, or in mixed. {tab === "time" && <>≈: {ESTIMATE_TITLE.toLowerCase()}.</>}
      </p>
      {groups.map((g) => (
        <GroupSection key={g.key} group={g} tab={tab} />
      ))}
    </>
  );
}

function GroupSection({ group, tab }: { group: Group; tab: Tab }) {
  const id = useId();
  return (
    <section className="metrics-group" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>
        {groupTitle(group.key)} <span className="metrics-count">· {plural(group.prs.length, "PR", "PRs")}</span>
      </h2>
      {tab === "time" ? <TimeTables group={group} /> : tab === "cost" ? <CostTables group={group} /> : <ReworkTables group={group} />}
    </section>
  );
}

// The issue of the PR, with a link to its watch, and the PR.
function PrCell({ pr }: { pr: MetricsPr }) {
  return (
    <>
      <Link to={`/watches/${encodeURIComponent(pr.watchId)}`}>{pr.issue ?? "Watch"}</Link> <PrLink url={pr.prUrl} />
    </>
  );
}

function Table({ caption, head, children }: { caption: string; head: string[]; children: ReactNode }) {
  return (
    <div className="metrics-table">
      <table>
        <caption>{caption}</caption>
        <thead>
          <tr>
            {head.map((h) => (
              <th key={h} scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

function TimeTables({ group }: { group: Group }) {
  const days = byDay(group.prs);
  const kinds = byKind(group.runs, (runs) => ({
    runs: runs.length,
    slotWait: spreadOf(runs.map((r) => r.slotWaitMs)),
    span: spreadOf(runs.map((r) => r.spanMs)),
    estimate: runs.some((r) => r.resumed && r.spanMs !== null),
  }));
  return (
    <>
      {days.length > 0 && (
        <Table caption="By day of the merge (p50 / p90)" head={["Day", "PRs", "Time to merge", "Slot wait", "Runs", "Other"]}>
          {days.map((d) => (
            <tr key={d.day}>
              <td>{d.day}</td>
              <td>{d.prs}</td>
              <td>{spreadText(d.timeToMerge)}</td>
              <td>{spreadText(d.slotWait)}</td>
              <td>
                <Estimate on={d.estimate}>{spreadText(d.span)}</Estimate>
              </td>
              <td>{spreadText(d.other)}</td>
            </tr>
          ))}
        </Table>
      )}
      {kinds.length > 0 && (
        <Table caption="Runs by kind (p50 / p90)" head={["Kind", "Runs", "Slot wait", "Span"]}>
          {kinds.map(({ kind, value }) => (
            <tr key={kind}>
              <td>{kind}</td>
              <td>{value.runs}</td>
              <td>{spreadText(value.slotWait)}</td>
              <td>
                <Estimate on={value.estimate}>{spreadText(value.span)}</Estimate>
              </td>
            </tr>
          ))}
        </Table>
      )}
      {group.prs.length > 0 && (
        <Table caption="PRs" head={["PR", "Time to merge", "Slot wait", "Runs", "Other", "By kind"]}>
          {group.prs.map((p) => (
            <tr key={p.pr.watchId}>
              <td>
                <PrCell pr={p.pr} />
              </td>
              <td>{formatMs(p.timeToMergeMs)}</td>
              <td>{formatMs(p.totals.slotWaitMs)}</td>
              <td>
                <Estimate on={p.totals.estimate}>{formatMs(p.totals.spanMs)}</Estimate>
              </td>
              <td>{formatMs(p.otherMs)}</td>
              <td>
                <KindList prs={p} cell={(t) => (t.timed === 0 ? "–" : <Estimate on={t.estimate}>{formatMs(t.spanMs)}</Estimate>)} />
              </td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}

// The p50 and the p90 of the values that are known.
const spreadOf = (values: (number | null)[]) => spread(values.filter((v): v is number => v !== null));

// The totals of each kind of the runs of the PR, for example "dev 30m 0s, review 5m 0s".
function KindList({ prs, cell }: { prs: PrStats; cell: (totals: ReturnType<typeof runTotals>) => ReactNode }) {
  const kinds = byKind(prs.pr.runs, runTotals);
  return (
    <>
      {kinds.map(({ kind, value }, i) => (
        <span key={kind}>
          {i > 0 && ", "}
          {kind} {value.runs > 1 && `×${value.runs} `}
          {cell(value)}
        </span>
      ))}
    </>
  );
}

function CostTables({ group }: { group: Group }) {
  const kinds = byKind(group.runs, runTotals);
  const all = runTotals(group.runs);
  return (
    <>
      {kinds.length > 0 && (
        <Table caption={`Runs by kind: ${usd(all.costUsd)} in total`} head={["Kind", "Runs", "Failed", "Tokens", "Cost"]}>
          {kinds.map(({ kind, value }) => (
            <tr key={kind}>
              <td>{kind}</td>
              <td>{value.runs}</td>
              <td>{value.failed}</td>
              <td>{shortTokens(value.tokens)}</td>
              <td>{usd(value.costUsd)}</td>
            </tr>
          ))}
        </Table>
      )}
      {group.prs.length > 0 && (
        <Table caption="PRs" head={["PR", "Runs", "Failed", "Tokens", "Cost", "By kind"]}>
          {group.prs.map((p) => (
            <tr key={p.pr.watchId}>
              <td>
                <PrCell pr={p.pr} />
              </td>
              <td>{p.totals.runs}</td>
              <td>{p.totals.failed}</td>
              <td>{shortTokens(p.totals.tokens)}</td>
              <td>{usd(p.totals.costUsd)}</td>
              <td>
                <KindList prs={p} cell={(t) => usd(t.costUsd)} />
              </td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}

// The rework of the PRs of the group. The group shows the p50, the p90 and the total of each count, then the counts of
// each PR. A count that is not known shows "–", and the p50, the p90 and the total take only the PRs with a known count. A group that has only the runs of mixed PRs has no PR: it shows a line in place of the tables.
function ReworkTables({ group }: { group: Group }) {
  if (group.prs.length === 0) return <p className="state">No PR has the totals in this group.</p>;
  return (
    <>
      <Table caption="Rework of the PRs" head={["Count", "p50", "p90", "Total"]}>
        {reworkTotals(group.prs).map((row) => (
          <tr key={row.label}>
            <td>{row.label}</td>
            <td>{row.p50 ?? "–"}</td>
            <td>{row.p90 ?? "–"}</td>
            <td>{row.total ?? "–"}</td>
          </tr>
        ))}
      </Table>
      <Table
        caption="PRs"
        head={[
          "PR",
          "Rounds",
          "Blocking",
          "Re-grill",
          "Proof defects",
          "Handoff",
          "Handoff runs with an outcome",
          "Hand-backs",
          "Answer",
          "Merge",
          "Extractions (filed / dropped / fixed)",
          "Questions",
          "Not taken (user / overseer)",
        ]}
      >
        {group.prs.map(({ pr }) => {
          const r = pr.rework;
          return (
            <tr key={pr.watchId}>
              <td>
                <PrCell pr={pr} />
              </td>
              <td>{r.rounds}</td>
              <td>{r.blockingFindings}</td>
              <td>{r.regrillBlocking ?? "–"}</td>
              <td>{r.proofDefects ?? "–"}</td>
              <td>{r.handoffRuns}</td>
              <td>{r.outcomes}</td>
              <td>{r.handBacks}</td>
              <td>{r.answerRuns}</td>
              <td>{r.mergeRuns}</td>
              <td>
                {r.extractions.recorded} ({r.extractions.filed} / {r.extractions.dropped} / {r.extractions.fixed})
              </td>
              <td>{r.questions}</td>
              <td>
                {r.notTaken.user} / {r.notTaken.overseer}
              </td>
            </tr>
          );
        })}
      </Table>
    </>
  );
}
