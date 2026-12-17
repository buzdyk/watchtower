import { useClient } from "../client.tsx";
import { TeamRunnerRow } from "../components/RunnerRow.tsx";
import { useTeam } from "../team.tsx";
import { liveKey, useLive } from "../useLive.ts";
import { LoadStrip } from "../components/LoadStrip.tsx";

// The days of the chart, today included.
export const MERGED_DAYS = 30;

// The start page: the runner row of the team of the pages, and the PRs of the team that merged on each of the last
// MERGED_DAYS days (UTC).
export function DashboardPage() {
  const client = useClient();
  const team = useTeam();
  const days = lastDays(MERGED_DAYS, new Date());
  const live = useLive(
    () => client.metrics.prs({ team, from: `${days[0]}T00:00:00.000Z`, to: `${days.at(-1)}T23:59:59.999Z` }),
    undefined,
    liveKey("metricsPrs", team, days[0], days.at(-1)),
  );
  const counts = days.map((day) => ({ day, count: live.data?.filter((pr) => pr.mergedAt.slice(0, 10) === day).length ?? 0 }));
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Dashboard
      </h1>
      <TeamRunnerRow />
      <h2 id="merged-title">PRs merged per day</h2>
      {live.error && !live.data ? (
        <p className="state-error" role="alert">
          Could not load the merged PRs.
        </p>
      ) : live.data ? (
        <MergedChart counts={counts} />
      ) : (
        <LoadStrip />
      )}
    </section>
  );
}

// The UTC days, as YYYY-MM-DD, of the n days that end with the day of now, oldest first.
export function lastDays(n: number, now: Date): string[] {
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Array.from({ length: n }, (_, i) => new Date(end - (n - 1 - i) * 86_400_000).toISOString().slice(0, 10));
}

// One bar for each day, in one hue. Each bar has a tooltip with its day and its count, and a table gives the same
// numbers to a screen reader. The largest count and the count of today have a label on the bar.
function MergedChart({ counts }: { counts: { day: string; count: number }[] }) {
  const width = 640;
  const height = 200;
  const top = 18;
  const bottom = 22;
  const gap = 2;
  const max = Math.max(1, ...counts.map((c) => c.count));
  const slot = width / counts.length;
  const bar = slot - gap;
  const scale = (height - top - bottom) / max;
  const peak = counts.findIndex((c) => c.count === max && max > 0);
  const total = counts.reduce((sum, c) => sum + c.count, 0);
  return (
    <figure className="merged-chart">
      <figcaption className="state-muted">
        {total} in the last {counts.length} days
      </figcaption>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-labelledby="merged-title" className="merged-chart-svg">
        <line className="merged-chart-axis" x1={0} x2={width} y1={height - bottom} y2={height - bottom} />
        {counts.map((c, i) => {
          const h = c.count * scale;
          const x = i * slot + gap / 2;
          const y = height - bottom - h;
          const label = i === peak || i === counts.length - 1;
          return (
            <g key={c.day}>
              <title>{`${c.day}: ${c.count} merged`}</title>
              {/* A hit target of the full height of the slot, so a short bar is easy to hover. */}
              <rect x={i * slot} y={top} width={slot} height={height - top - bottom} fill="transparent" />
              {h > 0 && <path className="merged-chart-bar" d={roundedTop(x, y, bar, h, Math.min(4, bar / 2, h))} />}
              {label && c.count > 0 && (
                <text className="merged-chart-value" x={x + bar / 2} y={y - 4} textAnchor="middle">
                  {c.count}
                </text>
              )}
            </g>
          );
        })}
        <text className="merged-chart-tick" x={0} y={height - 6}>
          {counts[0]!.day.slice(5)}
        </text>
        <text className="merged-chart-tick" x={width} y={height - 6} textAnchor="end">
          today
        </text>
      </svg>
      <table className="visually-hidden">
        <caption>PRs merged per day</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col">Merged</th>
          </tr>
        </thead>
        <tbody>
          {counts.map((c) => (
            <tr key={c.day}>
              <td>{c.day}</td>
              <td>{c.count}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

// A bar with rounded top corners of radius r, on the baseline.
function roundedTop(x: number, y: number, w: number, h: number, r: number): string {
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}
