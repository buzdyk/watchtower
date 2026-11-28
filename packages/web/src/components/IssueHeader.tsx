import type { ReactNode } from "react";
import { ApiRequestError } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { useLive } from "../useLive.ts";
import { topicsOf } from "../topics.ts";
import { Blockers } from "./Blockers.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { FailedMark } from "./FailedMark.tsx";
import { IssueIconLink, PrIconLink } from "./IconLinks.tsx";
import { PrMergedBadge } from "./PrMergedBadge.tsx";
import { IssueLink } from "./IssueLink.tsx";

// The key, the title and the Linear status of the issue. A 404 tells that the issue is not synced, so
// the header shows only the key, also after an earlier load gave the issue. A failed load keeps the
// last answer. With no answer, the key gets the failed mark. underTitle shows directly below the
// heading, or below the title line with titleLine. The blockers show below the status, and the children
// below them. With titleLine, the heading shows the title, or the key with no title, then an issue icon
// link and a PR icon link when prUrl is set. prMerged adds a PR merged badge after the PR link. The type
// accepts prUrl and prMerged only with titleLine. A copy button for the key is next to the heading, outside it, so the
// name of the heading does not hold its label.
type IssueHeaderProps = { issue: string; underTitle?: ReactNode; children?: ReactNode } & (
  | { titleLine: true; prUrl: string | null; prMerged?: boolean }
  | { titleLine?: false; prUrl?: never; prMerged?: never }
);

export function IssueHeader({
  issue,
  titleLine = false,
  prUrl = null,
  prMerged = false,
  underTitle,
  children,
}: IssueHeaderProps) {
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
      {titleLine ? (
        <div className="title-line">
          <h1 id="page-title" tabIndex={-1}>
            {data?.title || issue}
            {data === undefined && error && <FailedMark />}
          </h1>
          <IssueIconLink issue={issue} team={data?.team} />
          <CopyButton text={issue} label="Copy issue ID" />
          {prUrl && <PrIconLink url={prUrl} />}
          {prUrl && prMerged && <PrMergedBadge />}
        </div>
      ) : (
        <div className="title-line">
          <h1 id="page-title" tabIndex={-1}>
            <IssueLink issue={issue} team={data?.team} />
            {data && <> {data.title}</>}
            {data === undefined && error && <FailedMark />}
          </h1>
          <CopyButton text={issue} label="Copy issue ID" />
        </div>
      )}
      {underTitle}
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
