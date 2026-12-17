import type { Run } from "@watchtower/contract";
import { Time } from "../components/Time.tsx";
import { useNow } from "../useLive.ts";

// The runner reports the stack of a worktree each 30 s (WT-158). After three missed reports, the web app does not
// trust the last one: the state of the stack is unknown.
export const STACK_REPORT_LIMIT_MS = 90_000;

// True when the report is too old to show its state: the state of the stack is unknown (ADR 0010). Each view of a
// report checks this before it shows the state.
export function stackIsOld(stack: NonNullable<Run["stack"]>, now: number): boolean {
  return now - new Date(stack.reportedAt).getTime() > STACK_REPORT_LIMIT_MS;
}

// The last stack report of the run, read-only (ADR 0010). Null before the first report. The line is not a live
// region: a screen reader does not announce a change of the stack that the user did not cause. stale: the data is
// old (Live.saved). The age of the report is then the age of the data, so the line gives only the time of the report:
// it does not say that the stack is unknown, and it does not show a state.
export function RunStackLine({ run, stale = false }: { run: Run; stale?: boolean }) {
  const now = useNow();
  const stack = run.stack;
  if (!stack) return null;
  const at = stack.reportedAt;
  if (stale) {
    return (
      <p className="run-held">
        Last stack report <Time at={at} />
      </p>
    );
  }
  if (stackIsOld(stack, now)) {
    return (
      <p className="run-held">
        Stack unknown, last report <Time at={at} />
      </p>
    );
  }
  return (
    <>
      <p className="run-held">
        {stackState(stack)}, reported <Time at={at} />
      </p>
      {stack.worktreeRunnerPid !== null && <p className="run-held">A runner runs in this worktree</p>}
    </>
  );
}

// The state of a stack report that is not old: the caller checks stackIsOld first.
export function stackState(stack: NonNullable<Run["stack"]>): string {
  if (stack.services === null) return `Could not read the stack: ${stack.error ?? "no error given"}`;
  const notRunning = stack.services.filter((s) => s.state !== "running");
  if (stack.services.length === 0 || notRunning.length === stack.services.length) return "Stack down";
  if (notRunning.length === 0) return "Stack up";
  return `Stack partly up: ${notRunning.map((s) => `${s.name} ${s.state}`).join(", ")}`;
}
