import type { TargetRepo } from "@watchtower/contract";
import { Fragment } from "react";
import { Link } from "react-router";
import { runPath } from "../owner.ts";
import { useRunners } from "../runners.tsx";
import { Time } from "./Time.tsx";

// The state of the target repo of the runner of the team, from its last report (WT-1059): the mode of its Makefile,
// and the last make worktree that broke the contract. A partial set, a Makefile that does not read and a broken make
// worktree warn, so the user sees a problem of the project devcontainer without its log. Nothing before the first
// load, and for a team with no report. After a failed refresh, the line of the last load stays, as the other lines of
// the head do.
export function TargetRepoLine({ team }: { team: string }) {
  const report = useRunners().live.data?.find((r) => r.team === team)?.report;
  if (!report) return null;
  const target = report.targetRepo;
  if (!target) return <p className="card-meta runner-target">Target repo: unknown.</p>;
  return (
    <>
      <ModeLine target={target} />
      {target.worktreeFailure && <WorktreeFailure team={team} failure={target.worktreeFailure} />}
    </>
  );
}

function ModeLine({ target }: { target: TargetRepo }) {
  switch (target.mode) {
    case "stack":
      return <p className="card-meta runner-target">Target repo: stack mode (make worktree, up and down).</p>;
    case "no-stack":
      return <p className="card-meta runner-target">Target repo: no-stack mode (make worktree only).</p>;
    case "partial":
      return (
        <p className="card-meta runner-target runner-warn" role="status">
          Target repo: the Makefile misses the make targets{" "}
          {target.missing.map((t, i) => (
            <Fragment key={t}>
              {i > 0 && ", "}
              <code>{t}</code>
            </Fragment>
          ))}
          . Each run in a worktree fails. See <code>docs/target-repo.md</code> of Watch Tower.
        </p>
      );
    case "unreadable":
      return (
        <p className="card-meta runner-target runner-warn" role="status">
          Target repo: the Makefile does not read: {target.error ?? "unknown error"}. Each run in a worktree fails.
        </p>
      );
  }
}

// The status holds the failure with no time: the time changes each minute, and a screen reader reads the status again
// on each change. The error can be long, so it is in a block that is closed at first.
function WorktreeFailure({ team, failure }: { team: string; failure: NonNullable<TargetRepo["worktreeFailure"]> }) {
  return (
    <>
      <p className="card-meta runner-target runner-warn">
        <span role="status">
          <code>make worktree NAME={failure.name}</code> failed on the ready worktree of <code>{failure.branch}</code>
        </span>{" "}
        <Time at={failure.at} />: a target repo exits 0 there. <Link to={runPath(failure.runId, team)}>Open the run</Link>
      </p>
      <details className="runner-target-error">
        <summary>The error of make worktree</summary>
        <pre>{failure.error}</pre>
      </details>
    </>
  );
}
