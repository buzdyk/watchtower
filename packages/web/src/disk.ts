import type { DiskReport } from "@watchtower/contract";

const GIB = 1024 ** 3;

// The disks below the limit, as one sentence part: "/var/lib/docker and / have less than 5.0 GiB free".
// The Dashboard and the watch page use it, so the two lines say the same.
export function lowDisks(report: DiskReport): string {
  const low = report.disks.filter((d) => d.free !== null && d.free < report.minFree);
  return `${low.map((d) => d.path).join(" and ")} ${low.length === 1 ? "has" : "have"} less than ${gib(report.minFree)} free`;
}

export function amount(bytes: number): string {
  return (bytes / GIB).toFixed(1);
}

export function gib(bytes: number): string {
  return `${amount(bytes)} GiB`;
}
