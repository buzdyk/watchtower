const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const absolute = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });

const units: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 86_400],
  ["hour", 3_600],
  ["minute", 60],
];

export function formatRelative(iso: string, now = Date.now()): string {
  const seconds = Math.round((new Date(iso).getTime() - now) / 1000);
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return Math.abs(seconds) < 10 ? "just now" : relative.format(seconds, "second");
}

export function formatDate(iso: string): string {
  return absolute.format(new Date(iso));
}

// A short length of time, for example "45s", "3m 20s", "2h 5m" or "1d 4h".
export function formatDuration(fromIso: string, toIso: string | number = Date.now()): string {
  const to = typeof toIso === "number" ? toIso : new Date(toIso).getTime();
  let seconds = Math.max(0, Math.floor((to - new Date(fromIso).getTime()) / 1000));
  const parts: string[] = [];
  for (const [unit, size] of [["d", 86_400], ["h", 3_600], ["m", 60]] as const) {
    if (seconds >= size || parts.length > 0) parts.push(`${Math.floor(seconds / size)}${unit}`);
    seconds %= size;
    if (parts.length === 2) return parts.join(" ");
  }
  return [...parts, `${seconds}s`].join(" ");
}

const clock = new Intl.DateTimeFormat("en", { timeStyle: "medium" });
const day = new Intl.DateTimeFormat("en", { dateStyle: "medium" });

// The time of day with seconds, for example "9:00:05 AM". When the day is not today, the date comes
// first, for example "Oct 20, 2026, 9:00:05 AM".
export function formatTime(iso: string, now = Date.now()): string {
  const date = new Date(iso);
  const time = clock.format(date);
  return day.format(date) === day.format(now) ? time : `${day.format(date)}, ${time}`;
}

// A length of time in milliseconds, for example "340ms", "1.2s" or "2m 5s".
export function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  // A value from 59 950 ms rounds to "60.0s": it goes to the minutes.
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
  return formatDuration(new Date(0).toISOString(), Math.round(ms / 1000) * 1000);
}
