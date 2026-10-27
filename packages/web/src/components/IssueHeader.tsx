import type { ReactNode } from "react";
import { ApiRequestError } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { useLive } from "../useLive.ts";
import { topicsOf } from "../topics.ts";
import { Blockers } from "./Blockers.tsx";
import { FailedMark } from "./FailedMark.tsx";
import { IssueLink } from "./IssueLink.tsx";

// The key, the title and the Linear status of the issue. A 404 tells that the issue is not synced, so
// the header shows only the key, also after an earlier load gave the issue. A failed load keeps the
// last answer. With no answer, the key gets the failed mark. The blockers of the issue show below the
// status, and the children below them.
export function IssueHeader({ issue, children }: { issue: string; children?: ReactNode }) {
  const client = useClient();
  // Null when the store has no row for the key.
  const { data, error } = useLive(
    () =>
      client.issues.get(issue).catch((err: unknown) => {
        if (err instanceof ApiRequestError && err.status === 404) return null;
        throw err;
      }),
    topicsOf("issues"),
  );
  return (
    <header className="watch-header">
      <h1 id="page-title" tabIndex={-1}>
        <IssueLink issue={issue} />
        {data && <> {data.title}</>}
        {data === undefined && error && <FailedMark />}
      </h1>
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
