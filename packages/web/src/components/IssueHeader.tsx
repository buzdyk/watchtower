import type { ReactNode } from "react";
import { ApiRequestError, type Issue } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { liveKey, useLive } from "../useLive.ts";
import { topicsOf } from "../topics.ts";
import { Blockers } from "./Blockers.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { FailedMark } from "./FailedMark.tsx";
import { IssueIconLink, PrIconLink } from "./IconLinks.tsx";
import { PrMergedBadge } from "./PrMergedBadge.tsx";
import { IssueLink } from "./IssueLink.tsx";
import { useListedIssueTitle } from "../issueTitles.tsx";

// The key, the title and the Linear status of the issue. Before the first answer, the title is the one of the issue
// titles, so the heading does not change when the answer has the same title. A 404 tells that the issue is not synced, so
// the header shows only the key, also after an earlier load gave the issue. A failed load keeps the
// last answer. With no answer, the heading gets the failed mark, after the title of the issue titles or the
// key. underTitle shows directly below the
// heading, or below the title line with titleLine. The blockers show below the status, and the children
// below them. With titleLine, the heading shows the title, or the key with no title, then an issue icon
// link and a PR icon link when prUrl is set. prMerged adds a PR merged badge after the PR link. The type
// accepts prUrl and prMerged only with titleLine. A copy button for the key is next to the heading, outside it, so the
// name of the heading does not hold its label. row: the load of the issue by the caller, with the topics of
// useIssueRow. With row, the header does not load the issue.
type IssueHeaderProps = { issue: string; underTitle?: ReactNode; children?: ReactNode; row?: IssueRow } & (
  | { titleLine: true; prUrl: string | null; prMerged?: boolean }
  | { titleLine?: false; prUrl?: never; prMerged?: never }
);

// data: null when the store has no row for the key, undefined before the first answer.
export type IssueRow = { data: Issue | null | undefined; error: Error | undefined };

// The load of GET /issues/:key, with a 404 as null. The topics cover the blockers of the issue.
export function useIssueRow(issue: string): IssueRow {
  const client = useClient();
  const { data, error } = useLive(
    () =>
      client.issues.get(issue).catch((err: unknown) => {
        if (err instanceof ApiRequestError && err.status === 404) return null;
        throw err;
      }),
    topicsOf("issues"),
    liveKey("issue", issue),
  );
  return { data, error };
}

export function IssueHeader({ row, ...props }: IssueHeaderProps) {
  return row ? <IssueHeaderView {...props} row={row} /> : <LoadedIssueHeader {...props} />;
}

function LoadedIssueHeader(props: Omit<IssueHeaderProps, "row">) {
  const row = useIssueRow(props.issue);
  return <IssueHeaderView {...props} row={row} />;
}

function IssueHeaderView({
  issue,
  titleLine = false,
  prUrl = null,
  prMerged = false,
  underTitle,
  children,
  row: { data, error },
}: Omit<IssueHeaderProps, "row"> & { row: IssueRow }) {
  const listed = useListedIssueTitle(issue);
  const title = data === undefined ? listed : data?.title;
  return (
    <header className="watch-header">
      {titleLine ? (
        <div className="title-line">
          <h1 id="page-title" tabIndex={-1}>
            {title || issue}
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
            {title && <> {title}</>}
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
