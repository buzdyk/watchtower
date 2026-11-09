const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const absolute = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });
const day = new Intl.DateTimeFormat("en", { dateStyle: "medium" });

// From this age on, a relative time gives the date: "Oct 20, 2026", not "12 days ago".
const WEEK_S = 7 * 86_400;

const units: [Intl.RelativeTimeFormatUnit, number][] = [
  ["hour", 3_600],
  ["minute", 60],
];

// The number of days in local time from the day of now to the day of the date. A day in local time can have 23 or
// 25 hours, so the count rounds.
function calendarDays(date: Date, now: number): number {
  const start = (time: Date) => new Date(time.getFullYear(), time.getMonth(), time.getDate()).getTime();
  return Math.round((start(date) - start(new Date(now))) / 86_400_000);
}

// A time relative to now, for example "just now", "5 minutes ago" or "in 2 hours". From 24 hours on, the text counts
// days in local time: a time on Sunday at 23:00 is "2 days ago" on Tuesday at 00:30. A time a week or more from now
// gives the date, and so does a time 7 or more days in local time from now.
export function formatRelative(iso: string, now = Date.now()): string {
  const date = new Date(iso);
  const seconds = Math.round((date.getTime() - now) / 1000);
  const days = calendarDays(date, now);
  if (Math.abs(seconds) >= WEEK_S || Math.abs(days) >= 7) return day.format(date);
  // On the day that a clock goes back one hour, 24 hours ago can be the same day: the text gives hours.
  if (Math.abs(seconds) >= 86_400 && days !== 0) return relative.format(days, "day");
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
