import { useId, type KeyboardEvent, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { type JevAgreement, type JevHandoffRow, type MetricsPr, METRICS_DEFAULT_DAYS } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { PrLink } from "../components/PrLink.tsx";
import { byDay, byKind, type Group, groupsOf, MIXED, NONE, type PrStats, reworkTotals, runTime, runTotals, slotOpen, spread, type Spread, waitsByReason } from "../metrics.ts";
import { MAIN_TEAM, pickerTeams, useRunners, useTeams } from "../runners.tsx";
import { formatMs } from "../time.ts";
import { shortTokens } from "../usage.ts";
import { useLive } from "../useLive.ts";

const TABS = [
  { key: "time", label: "Time" },
  { key: "cost", label: "Cost" },
  { key: "rework", label: "Rework" },
  { key: "jev", label: "Jev" },
] as const;
type Tab = (typeof TABS)[number]["key"];

const DAY_MS = 24 * 60 * 60 * 1000;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// The day of the URL when it is a day of the calendar, for example not 2026-13-01. Else null.
const dayParam = (params: URLSearchParams, key: string): string | null => {
  const value = params.get(key) ?? "";
  const ms = Date.parse(value);
  return DAY.test(value) && Number.isFinite(ms) && dayOf(ms) === value ? value : null;
};

// The earliest default from, as in the api. The api refuses a day before the year 1.
const EARLIEST = Date.parse("0001-01-01T00:00:00.000Z");

// The range is in the URL (?from=2026-11-01&to=2026-11-15), as days in UTC, both included. With no from, the range
// starts METRICS_DEFAULT_DAYS days before to, but not before EARLIEST. With no to, it ends today.
// The days have the form YYYY-MM-DD, so a comparison of the strings compares the days.
function rangeOf(params: URLSearchParams, now = Date.now()) {
  const to = dayParam(params, "to") ?? dayOf(now);
  const from = dayParam(params, "from") ?? dayOf(Math.max(EARLIEST, Date.parse(to) - METRICS_DEFAULT_DAYS * DAY_MS));
  return { from, to };
}

export const ESTIMATE_TITLE = "An estimate: the span of a resumed run from before the turn log includes the waits between its turns";
const BETWEEN_ESTIMATE = "this value does not include the waits between the turns of a run from before the turn log";
export const BETWEEN_ESTIMATE_TITLE = `An estimate: ${BETWEEN_ESTIMATE}`;
export const OTHER_ESTIMATE_TITLE = "An estimate: a run is not over, so this time includes a part of the time of that run";
export const OTHER_CLAMPED_TITLE = "An estimate: the slot waits, the runs and the waits between turns of a PR are longer than its time to merge, so its other time is 0";
export const PARTIAL_TITLE = "A run is not over: the value is at least this";

// The mark of a time that is an estimate, by default because it includes the span of a resumed run. The glyph shows
// the mark. A screen reader reads the hidden text.
function Estimate({ on, title = ESTIMATE_TITLE, children }: { on: boolean; title?: string; children: ReactNode }) {
  return on ? (
    <>
      <span className="metrics-estimate" title={title} aria-hidden="true">
        ≈
      </span>
      <span className="visually-hidden">estimate </span>
      {children}
    </>
  ) : (
    <>{children}</>
  );
}

// The mark of a value that does not include all of a run that is not over. The glyph shows the mark. A screen reader
// reads the hidden text.
function Partial({ on, children }: { on: boolean; children: ReactNode }) {
  return on ? (
    <>
      <span className="metrics-partial" title={PARTIAL_TITLE} aria-hidden="true">
        ≥
      </span>
      <span className="visually-hidden">at least </span>
      {children}
    </>
  ) : (
    <>{children}</>
  );
}

// The title of the estimate mark of an other time: the reason or the reasons for the mark.
const otherTitle = (open: boolean, clamped: boolean) =>
  [open && OTHER_ESTIMATE_TITLE, clamped && OTHER_CLAMPED_TITLE].filter(Boolean).join(". ");

// A time of the page. A zero time shows as "0s" and not as "0ms", as the other times of the page are in seconds,
// minutes and hours.
const duration = (value: number) => (value === 0 ? "0s" : formatMs(value));
const ms = (value: number | null) => (value === null ? "–" : duration(value));
const spreadText = (s: Spread) => `${ms(s.p50)} / ${ms(s.p90)}`;
const usd = (value: number) => `$${value.toFixed(2)}`;
const plural = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;

const groupTitle = (key: string) =>
  key === MIXED ? "mixed: runs of two or more versions" : key === NONE ? "none: no bundle version" : key;

// The time to merge, the cost and the rework of the merged PRs, grouped by bundle version. The api gives the PRs and their
// runs. The page makes the groups, the days and the p50 and the p90.
export function MetricsPage() {
  const id = useId();
  const [params, setParams] = useSearchParams();
  const { live } = useRunners();
  const teams = useTeams();
  // A team in the URL can be in the list that is not loaded yet. The page waits for the list, so that it does not
  // load the metrics of WT first. After a failed first load, the page does not know the team, so it shows no
  // metrics. Only a list that loaded and does not have the team opens WT.
  const named = params.get("team") || MAIN_TEAM;
  const team = teams.includes(named) ? named : MAIN_TEAM;
  const unknown = named !== MAIN_TEAM && !live.data;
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
          <label htmlFor={`${id}-from`}>{tab === "jev" ? "From (UTC)" : "Merged from (UTC)"}</label>
          <input id={`${id}-from`} type="date" value={from} max={to} onChange={(e) => e.target.value && set("from", e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={`${id}-to`}>to (UTC)</label>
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
        {unknown && live.error ? (
          <p className="state state-error" role="alert">
            Could not load the teams. The metrics of {named} do not show.
          </p>
        ) : unknown ? (
          <p className="state" role="status">
            Loading…
          </p>
        ) : from > to ? (
          // The api refuses this range. The page tells the reason and does not ask the api.
          <p className="state state-error" role="alert">
            The from day is after the to day.
          </p>
        ) : tab === "jev" ? (
          // A new body for each team and range, so that each load is of that team and range.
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
  const open = prs.some((pr) => pr.runs.some((r) => r.endedAt === null));
  const otherEstimate = groups.some((g) => g.prs.some((p) => p.otherEstimate));
  const betweenEstimate = groups.some((g) => g.prs.some((p) => p.totals.betweenEstimate));
  return (
    <>
      <p className="metrics-note">
        {plural(prs.length, "merged PR", "merged PRs")}. Each run counts in the group of its bundle version. The totals of a PR count in
        the group of the version of all its runs, or in mixed. {tab === "time" && <>≈: {ESTIMATE_TITLE.toLowerCase()}.</>}{" "}
        {tab === "time" && otherEstimate && (
          <>
            ≈ on Other: an estimate when a run is not over, or when the slot waits, the runs and the waits between turns of a PR are
            longer than its time to merge.{" "}
          </>
        )}
        {tab === "time" && betweenEstimate && <>≈ on Between turns: {BETWEEN_ESTIMATE}. </>}
        {tab !== "rework" && open && <>≥: {PARTIAL_TITLE.toLowerCase()}.</>}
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
      {tab === "time" ? <TimeTables group={group} /> : tab === "cost" ? <CostTables group={group} /> : <ReworkTables group={group} />}
    </section>
  );
}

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
  // open: a run of the kind that is not over has a span from its ended turns, so the span is at least the value.
  // slotOpen: a run of the kind is slotOpen, so the slot wait is at least the value. With no slot wait in the values,
  // the cell shows no mark.
  const kinds = byKind(group.runs, (runs) => {
    const times = runs.map(runTime);
    return {
      runs: runs.length,
      slotWait: spreadOf(times.map((t) => t.slotWaitMs)),
      span: spreadOf(times.map((t) => t.spanMs)),
      estimate: times.some((t) => t.estimate),
      open: runs.some((r, i) => r.endedAt === null && times[i]!.spanMs !== null),
      slotOpen: runs.some(slotOpen),
    };
  });
  const waits = waitsByReason(group.runs);
  return (
    <>
      {days.length > 0 && (
        <Table caption="By day of the merge (UTC, p50 / p90)" head={["Day", "PRs", "Time to merge", "Slot wait", "Runs", "Between turns", "Other"]}>
          {days.map((d) => (
            <tr key={d.day}>
              <td>{d.day}</td>
              <td>{d.prs}</td>
              <td>{spreadText(d.timeToMerge)}</td>
              <td>
                <Partial on={d.slotOpen}>{spreadText(d.slotWait)}</Partial>
              </td>
              <td>
                <Partial on={d.open}>
                  <Estimate on={d.estimate}>{spreadText(d.span)}</Estimate>
                </Partial>
              </td>
              <td>
                {d.between.p50 === null ? (
                  "–"
                ) : (
                  <Partial on={d.open}>
                    <Estimate on={d.betweenEstimate} title={BETWEEN_ESTIMATE_TITLE}>
                      {spreadText(d.between)}
                    </Estimate>
                  </Partial>
                )}
              </td>
              <td>
                <Estimate on={d.otherEstimate} title={otherTitle(d.open, d.otherClamped)}>
                  {spreadText(d.other)}
                </Estimate>
              </td>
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
              <td>
                <Partial on={value.slotOpen && value.slotWait.p50 !== null}>{spreadText(value.slotWait)}</Partial>
              </td>
              <td>
                <Partial on={value.open}>
                  <Estimate on={value.estimate}>{spreadText(value.span)}</Estimate>
                </Partial>
              </td>
            </tr>
          ))}
        </Table>
      )}
      {waits.length > 0 && (
        <Table caption="Waits between turns by reason (p50 / p90)" head={["Reason", "Waits", "Wait"]}>
          {waits.map((w) => (
            <tr key={w.reason}>
              <td>{w.reason}</td>
              <td>{w.waits}</td>
              <td>{spreadText(w.spread)}</td>
            </tr>
          ))}
        </Table>
      )}
      {group.prs.length > 0 && (
        <Table caption="PRs" head={["PR", "Time to merge", "Slot wait", "Runs", "Between turns", "Other", "By kind"]}>
          {group.prs.map((p) => (
            <tr key={p.pr.watchId}>
              <td>
                <PrCell pr={p.pr} />
              </td>
              <td>{duration(p.timeToMergeMs)}</td>
              <td>
                <Partial on={p.totals.slotOpen > 0}>{duration(p.totals.slotWaitMs)}</Partial>
              </td>
              <td>
                <Partial on={p.totals.open > 0}>
                  <Estimate on={p.totals.estimate}>{duration(p.totals.spanMs)}</Estimate>
                </Partial>
              </td>
              <td>
                {p.totals.logged === 0 ? (
                  "–"
                ) : (
                  <Partial on={p.totals.open > 0}>
                    <Estimate on={p.totals.betweenEstimate} title={BETWEEN_ESTIMATE_TITLE}>
                      {duration(p.totals.betweenMs)}
                    </Estimate>
                  </Partial>
                )}
              </td>
              <td>
                <Estimate on={p.otherEstimate} title={otherTitle(p.totals.open > 0, p.otherClamped)}>
                  {duration(p.otherMs)}
                </Estimate>
              </td>
              <td>
                <KindList
                  prs={p}
                  cell={(t) =>
                    t.timed === 0 && t.open === 0 ? (
                      "–"
                    ) : (
                      <Partial on={t.open > 0}>
                        <Estimate on={t.estimate}>{duration(t.spanMs)}</Estimate>
                      </Partial>
                    )
                  }
                />
              </td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}

// The p50 and the p90 of the values that are known. A run with no claim has no slot wait, and a run with no ended turn
// has no span: such a run is not in these values.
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
        <Table caption={`Runs by kind: ${all.open > 0 ? "at least " : ""}${usd(all.costUsd)} in total`} head={["Kind", "Runs", "Failed", "Tokens", "Cost"]}>
          {kinds.map(({ kind, value }) => (
            <tr key={kind}>
              <td>{kind}</td>
              <td>{value.runs}</td>
              <td>{value.failed}</td>
              <td>
                <Partial on={value.open > 0}>{shortTokens(value.tokens)}</Partial>
              </td>
              <td>
                <Partial on={value.open > 0}>{usd(value.costUsd)}</Partial>
              </td>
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
              <td>
                <Partial on={p.totals.open > 0}>{shortTokens(p.totals.tokens)}</Partial>
              </td>
              <td>
                <Partial on={p.totals.open > 0}>{usd(p.totals.costUsd)}</Partial>
              </td>
              <td>
                <KindList prs={p} cell={(t) => <Partial on={t.open > 0}>{usd(t.costUsd)}</Partial>} />
              </td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}

// The rework of the PRs of the group. The group shows the p50, the p90 and the total of each count, then the counts of
// each PR. A count that is not known shows "–", and the p50, the p90 and the total take only the PRs with a known
// count. A group that has only the runs of mixed PRs has no PR: it shows a line in place of the tables.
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
        caption="PRs. Extractions: filed / dropped / fixed. Not taken: user / overseer."
        head={[
          "PR",
          "Rounds",
          "Blocking",
          "Re-grill",
          "Proof",
          "Handoff",
          "Outcomes",
          "Hand-backs",
          "Answer",
          "Merge",
          "Extractions",
          "Questions",
          "Not taken",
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

// The result of a handoff shape against what the handoff run found (ADR 0031): a skim or a light review that found a
// blocker or a defect was too light, and a full review that found none took more care than needed.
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
