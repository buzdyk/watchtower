import { useId } from "react";
import { Link } from "react-router";
import { type Health, RunKind } from "@watchtower/contract";
import { Time } from "../components/Time.tsx";
import { formatDuration } from "../time.ts";
import { useNow } from "../useLive.ts";

// The live state of the runner of the team (WT-957): the slots, the failures of the last hour, the restarts and the
// heartbeat gaps of the last 24 h. The tab only reads. It is not a live region: a screen reader does not announce a
// change that the user did not cause.
export function HealthPanel({ health, loading, error }: { health?: Health; loading: boolean; error?: Error }) {
  const id = useId();
  return (
    <section className="ops-health" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="section-title">
        Health
      </h2>
      {loading && (
        <p className="state" role="status">
          Loading…
        </p>
      )}
      {error && (
        <p className="state state-error" role="alert">
          {health ? "Could not refresh the health. Showing the last data." : `Could not load the health: ${error.message}`}
        </p>
      )}
      {health && (
        <>
          <Slots slots={health.slots} />
          <Failures groups={health.failedLastHour} />
          <Restarts restarts={health.restarts} />
          <Gaps gaps={health.heartbeatGaps} />
        </>
      )}
    </section>
  );
}

function Slots({ slots }: { slots: Health["slots"] }) {
  const id = useId();
  const now = useNow();
  const kinds = RunKind.options.filter((kind) => slots.active[kind] > 0 || slots.queued[kind] > 0);
  // The supervisor runs the ops runs, so they take no slot of the runner. The table still shows them.
  const sum = (counts: Record<RunKind, number>) =>
    RunKind.options.filter((kind) => kind !== "ops").reduce((total, kind) => total + counts[kind], 0);
  return (
    <section aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Slots</h3>
      <p>
        {slots.maxRuns === null
          ? "No runner report: the max runs is unknown."
          : `${sum(slots.active)} of ${slots.maxRuns} slots active, ${slots.forced ?? 0} forced. ${sum(slots.queued)} queued.`}
      </p>
      {kinds.length === 0 ? (
        <p className="state">No run is active or queued.</p>
      ) : (
        <table className="health-slots" aria-label="Runs by kind">
          <thead>
            <tr>
              <th scope="col">Kind</th>
              <th scope="col">Active</th>
              <th scope="col">Queued</th>
            </tr>
          </thead>
          <tbody>
            {kinds.map((kind) => (
              <tr key={kind}>
                <th scope="row">{kind}</th>
                <td>{slots.active[kind]}</td>
                <td>{slots.queued[kind]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p>
        {slots.oldestQueuedAt === null ? (
          "No queued run waits for a slot."
        ) : (
          <>
            The oldest queued run waits for {formatDuration(slots.oldestQueuedAt, now)}, since{" "}
            <Time at={slots.oldestQueuedAt} />.
          </>
        )}
      </p>
    </section>
  );
}

function Failures({ groups }: { groups: Health["failedLastHour"] }) {
  const id = useId();
  return (
    <section aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Failed in the last hour</h3>
      {groups.length === 0 ? (
        <p className="state">No run failed in the last hour.</p>
      ) : (
        <ul className="stack health-failures" aria-label="Failures by error">
          {groups.map((group) => (
            <li key={group.error}>
              <p>
                <strong>{group.count === 1 ? "1 run" : `${group.count} runs`}</strong>:{" "}
                {group.error ? <code>{group.error}</code> : "no error text"}
              </p>
              <p className="card-meta">
                {group.runIds.map((runId, i) => (
                  <Link key={runId} to={`/runs/${encodeURIComponent(runId)}`} aria-label={`Run ${i + 1} of the group`}>
                    {runId.slice(0, 8)}
                  </Link>
                ))}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Restarts({ restarts }: { restarts: Health["restarts"] }) {
  const id = useId();
  return (
    <section aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Restarts in the last 24 h</h3>
      {restarts.length === 0 ? (
        <p className="state">No restart of the runner.</p>
      ) : (
        <ul className="health-list" aria-label="Restarts">
          {restarts.map((r) => (
            <li key={`${r.at}-${r.runner}`}>
              <Time at={r.at} /> runner <code title={r.runner}>{r.runner.slice(0, 8)}</code>
              {r.pid !== null && <>, pid {r.pid}</>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Gaps({ gaps }: { gaps: Health["heartbeatGaps"] }) {
  const id = useId();
  const now = useNow();
  return (
    <section aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Heartbeat gaps in the last 24 h</h3>
      {gaps.length === 0 ? (
        <p className="state">No gap in the heartbeat of the runner.</p>
      ) : (
        <ul className="health-list" aria-label="Heartbeat gaps">
          {gaps.map((gap) => (
            <li key={gap.to ?? "open"}>
              {gap.to === null ? (
                <>
                  No heartbeat for {formatDuration(gap.from, now)}, since <Time at={gap.from} />
                </>
              ) : (
                <>
                  {formatDuration(gap.from, gap.to)} with no heartbeat, until <Time at={gap.to} />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
