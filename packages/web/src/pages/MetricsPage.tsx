import { useId, type KeyboardEvent, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { type JevAgreement, type JevHandoffRow, type MetricsPr, METRICS_DEFAULT_DAYS } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { PrLink } from "../components/PrLink.tsx";
import { byDay, byKind, type Group, groupsOf, MIXED, NONE, type PrStats, runTotals, spread, type Spread } from "../metrics.ts";
import { MAIN_TEAM, pickerTeams, useTeams } from "../runners.tsx";
import { formatMs } from "../time.ts";
import { shortTokens } from "../usage.ts";
import { useLive } from "../useLive.ts";

const TABS = [
  { key: "time", label: "Time" },
  { key: "cost", label: "Cost" },
  { key: "jev", label: "Jev" },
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

// The time to merge and the cost of the merged PRs, grouped by bundle version (WT-931). The api gives the PRs and their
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
          <label htmlFor={`${id}-from`}>{tab === "jev" ? "From" : "Merged from"}</label>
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
        {tab === "jev" ? (
          <JevBody key={`${team}|${from}|${to}`} team={team} from={from} to={to} />
        ) : (
          <MetricsBody key={`${team}|${from}|${to}`} team={team} from={from} to={to} tab={tab} />
        )}
      </div>
    </section>
  );
}

function MetricsBody({ team, from, to, tab }: { team: string; from: string; to: string; tab: Exclude<Tab, "jev"> }) {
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

function Groups({ prs, tab }: { prs: MetricsPr[]; tab: Exclude<Tab, "jev"> }) {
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

function GroupSection({ group, tab }: { group: Group; tab: Exclude<Tab, "jev"> }) {
  const id = useId();
  return (
    <section className="metrics-group" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>
        {groupTitle(group.key)} <span className="metrics-count">· {plural(group.prs.length, "PR", "PRs")}</span>
      </h2>
      {tab === "time" ? <TimeTables group={group} /> : <CostTables group={group} />}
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

// The result of a handoff shape against what the handoff run found (ADR 0031): a skim or a light review that found a
// blocker or a defect was too light, and a full review that found none took more care than needed. A full review that
// found a blocker in the slice grill counts as found: ADR 0031 makes it the proxy for a blocker that a light review misses.
export function handoffResult(row: Pick<JevHandoffRow, "review" | "outcome">) {
  if (row.review !== "full" && row.outcome === "found") return "miss: too light";
  if (row.review === "full" && row.outcome === "clean") return "more care than needed";
  return "match";
}

// The share of the count of the rows that pass, for example "3 of 4 match".
const share = <T extends { count: number }>(rows: T[], pass: (row: T) => boolean) => {
  const total = rows.reduce((sum, r) => sum + r.count, 0);
  return `${rows.filter(pass).reduce((sum, r) => sum + r.count, 0)} of ${total}`;
};

function JevBody({ team, from, to }: { team: string; from: string; to: string }) {
  const client = useClient();
  const live = useLive(() => client.metrics.jev({ team, from: `${from}T00:00:00.000Z`, to: `${to}T23:59:59.999Z` }));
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
  return <JevTables agreement={live.data} />;
}

// The picks of Jev against the final decision, by Jev model and week (WT-931). The weeks start on Monday, in UTC.
function JevTables({ agreement: { extraction, handoff } }: { agreement: JevAgreement }) {
  if (extraction.length === 0 && handoff.length === 0) return <p className="state">No Jev answer with a final decision in this range.</p>;
  return (
    <>
      <p className="metrics-note">
        Extraction hint: the top action of the hint against the final action, by the week of the decision. Only the decisions
        of the user count. Handoff shape: the review and the proof of the pick against what the handoff run found, by the week
        of the run. Only the reviews that Jev picked count, not the reviews that a rule forced. The weeks start on Monday, in
        UTC. The first and the last week count only the days in the range.
      </p>
      {extraction.length > 0 && (
        <Table
          caption={`Extraction hint: ${share(extraction, (r) => r.hint === r.final)} match`}
          head={["Week", "Model", "Hint", "Final", "Result", "Count"]}
        >
          {extraction.map((r) => (
            <tr key={`${r.week}|${r.model}|${r.hint}|${r.final}`}>
              <td>{r.week}</td>
              <td>{r.model}</td>
              <td>{r.hint}</td>
              <td>{r.final}</td>
              <td>{r.hint === r.final ? "match" : "miss"}</td>
              <td>{r.count}</td>
            </tr>
          ))}
        </Table>
      )}
      {extraction.length === 0 && <p className="state">No extraction hint with a final decision in this range.</p>}
      {handoff.length > 0 && (
        <Table
          caption={`Handoff shape: ${share(handoff, (r) => handoffResult(r) === "miss: too light")} too light`}
          head={["Week", "Model", "Review", "Proof", "Outcome", "Result", "Count"]}
        >
          {handoff.map((r) => (
            <tr key={`${r.week}|${r.model}|${r.review}|${r.proof}|${r.outcome}`}>
              <td>{r.week}</td>
              <td>{r.model}</td>
              <td>{r.review}</td>
              <td>{r.proof}</td>
              <td>{r.outcome}</td>
              <td>{handoffResult(r)}</td>
              <td>{r.count}</td>
            </tr>
          ))}
        </Table>
      )}
      {handoff.length === 0 && <p className="state">No handoff run with a review that Jev picked and an outcome in this range.</p>}
    </>
  );
}
