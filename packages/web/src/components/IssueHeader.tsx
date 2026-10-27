import type { ReactNode } from "react";
import { ApiRequestError } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { REFRESH_MS, usePolling } from "../usePolling.ts";
import { Blockers } from "./Blockers.tsx";
import { FailedMark } from "./FailedMark.tsx";
import { IssueIconLink, PrIconLink } from "./IconLinks.tsx";
import { IssueLink } from "./IssueLink.tsx";

// The key, the title and the Linear status of the issue. A 404 tells that the issue is not synced, so
// the header shows only the key, also after an earlier load gave the issue. A failed load keeps the
// last answer. With no answer, the key gets the failed mark. The blockers of the issue show below the
// status, and the children below them.
// With titleLine (the watch page), the heading shows the title, or the key with no title. An icon link to
// the issue and an icon link to the PR (when prUrl is set) follow it on the same line.
export function IssueHeader({
  issue,
  titleLine = false,
  prUrl = null,
  children,
}: {
  issue: string;
  titleLine?: boolean;
  prUrl?: string | null;
  children?: ReactNode;
}) {
  const client = useClient();
  // Null when the store has no row for the key.
  const { data, error } = usePolling(
    () =>
      client.issues.get(issue).catch((err: unknown) => {
        if (err instanceof ApiRequestError && err.status === 404) return null;
        throw err;
      }),
    REFRESH_MS,
  );
  return (
    <header className="watch-header">
      {titleLine ? (
        <div className="title-line">
          <h1 id="page-title" tabIndex={-1}>
            {data?.title || issue}
            {data === undefined && error && <FailedMark />}
          </h1>
          <IssueIconLink issue={issue} />
          {prUrl && <PrIconLink url={prUrl} />}
        </div>
      ) : (
        <h1 id="page-title" tabIndex={-1}>
          <IssueLink issue={issue} />
          {data && <> {data.title}</>}
          {data === undefined && error && <FailedMark />}
        </h1>
      )}
      {data && (
        <p className="card-meta">
          <span className="badge">
            <span className="visually-hidden">Linear status </span>
            {data.status}
          </span>
        </p>
      )}
      {data && <Blockers blockers={data.blockers} />}
      {children}
    </header>
  );
}
