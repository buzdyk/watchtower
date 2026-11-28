import type { TargetRepo } from "@watchtower/contract";
import { Fragment } from "react";
import { Link } from "react-router";
import { runPath } from "../owner.ts";
import { useRunners } from "../runners.tsx";
import { settingsPath } from "../settings.ts";
import { Time } from "./Time.tsx";

// The state of the target repo of the runner of the team, from its last report: the mode of its Makefile and the last
// make worktree that broke the contract, and the hold and full review paths that match no file. Nothing before the first load and for a team with no report. After a failed
// refresh, the line of the last load stays.
// Each line has a status that stays in the row while a report exists, empty while it has no warning, so a screen
// reader reads a warning that a later report brings.
export function TargetRepoLine({ team }: { team: string }) {
  const report = useRunners().live.data?.find((r) => r.team === team)?.report;
  if (!report) return null;
  const target = report.targetRepo;
  const warning = target && modeWarning(target);
  const failure = target?.worktreeFailure;
  return (
    <>
      <p className={warning ? "card-meta runner-target runner-warn" : "card-meta runner-target"}>
        {!warning && modeText(target)}
        <span role="status">{warning}</span>
      </p>
      <WorktreeFailure team={team} failure={failure ?? null} />
      <UnmatchedPaths
        team={team}
        paths={target?.unmatchedPaths?.mergeHoldPaths ?? []}
        text={["Target repo: these merge hold paths match no file: ", ". A change to them needs no person."]}
      />
      <UnmatchedPaths
        team={team}
        paths={target?.unmatchedPaths?.fullReviewPaths ?? []}
        text={["Target repo: these full review paths match no file: ", ". They give no full review."]}
      />
    </>
  );
}

function modeText(target: TargetRepo | null) {
  if (target?.mode === "stack") return "Target repo: stack mode (make worktree, up and down).";
  if (target?.mode === "no-stack") return "Target repo: no-stack mode (make worktree only).";
  return "Target repo: unknown.";
}

function modeWarning(target: TargetRepo) {
  switch (target.mode) {
    case "partial":
      return (
        <>
          Target repo: the Makefile misses the make targets{" "}
          <CodeList items={target.missing} />
          . Each run in a worktree fails. See <code>docs/target-repo.md</code> of Watch Tower.
        </>
      );
    case "unreadable":
      return <>Target repo: the Makefile does not read: {target.error ?? "unknown error"}. Each run in a worktree fails.</>;
    default:
      return null;
  }
}

// The status holds the failure with no time: the time changes each minute, and a screen reader reads the status again
// on each change. The error can be long, so it is in a block that is closed at first.
function WorktreeFailure({ team, failure }: { team: string; failure: TargetRepo["worktreeFailure"] }) {
  return (
    <>
      <p className={failure ? "card-meta runner-target runner-warn" : "runner-target-none"}>
        <span role="status">
          {failure && (
            <>
              <code>make worktree NAME={failure.name}</code> failed on the ready worktree of <code>{failure.branch}</code>
            </>
          )}
        </span>
        {failure && (
          <>
            {" "}
            <Time at={failure.at} />: a target repo exits 0 there. <Link to={runPath(failure.runId, team)}>Open the run</Link>
          </>
        )}
      </p>
      {failure && (
        <details className="runner-target-error">
          <summary>The error of make worktree</summary>
          <pre>{failure.error}</pre>
        </details>
      )}
    </>
  );
}

// The entries of a list of the settings that match no file of the target repo, at the version of the last check of the
// runner, and a link to the settings where the user fixes the list. The link is out of the status: it does not change.
function UnmatchedPaths({ team, paths, text: [before, after] }: { team: string; paths: string[]; text: [string, string] }) {
  const warn = paths.length > 0;
  return (
    <p className={warn ? "card-meta runner-target runner-warn" : "runner-target-none"}>
      <span role="status">
        {warn && (
          <>
            {before}
            <CodeList items={paths} />
            {after}
          </>
        )}
      </span>
      {warn && (
        <>
          {" "}
          <Link to={settingsPath(team)}>Open the settings</Link>
        </>
      )}
    </p>
  );
}

// A list of the settings can hold an entry two times, so the key is the index.
export function CodeList({ items }: { items: readonly string[] }) {
  return items.map((t, i) => (
    <Fragment key={i}>
      {i > 0 && ", "}
      <code>{t}</code>
    </Fragment>
  ));
}
