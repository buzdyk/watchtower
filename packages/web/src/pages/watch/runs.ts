import type { Run, WatchWithRuns } from "@watchtower/contract";

// As in the API: a waiting run is active, because the answer to its question resumes it. An interrupted run
// is active, because the runner resumes it.
export const isActive = (r: Run) =>
  r.status === "queued" || r.status === "running" || r.status === "waiting" || r.status === "interrupted";

// A watch with an ops run is an ops watch: it takes no other run, no issue and no message (ADR 0017).
export const isOps = (watch: WatchWithRuns) => watch.runs.some((r) => r.kind === "ops");
