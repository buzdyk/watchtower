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
