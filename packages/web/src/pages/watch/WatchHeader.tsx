import type { ReactNode } from "react";
import type { Watch } from "@watchtower/contract";
import { PrIconLink } from "../../components/IconLinks.tsx";
import { IssueHeader } from "../../components/IssueHeader.tsx";
import { PrMergedBadge } from "../../components/PrMergedBadge.tsx";
import { Time } from "../../components/Time.tsx";
import { useOpenWatches } from "../../openWatches.tsx";
import { startedWords } from "../../writer.ts";

// The header of the watch page: the header of the issue of the watch, or "Watch" for a watch without an issue. watch:
// the watch of the page, undefined before its load ends. Before the load, the header reads the watch from the open
// watches of the team, so the title of an open watch does not change when the load ends. A watch that the open watches
// do not have shows "Watch" until its load ends. doneLine shows below the title. The children show at the end of the
// header.
export function WatchHeader({
  watchId,
  watch,
  doneLine,
  children,
}: {
  watchId: string;
  watch: Watch | undefined;
  doneLine: ReactNode;
  children: ReactNode;
}) {
  const open = useOpenWatches();
  const shown = watch ?? open.data?.find((w) => w.id === watchId);
  // The PR of the watch shows in the header as an icon link, not on its run rows.
  const prUrl = shown?.prUrl ?? null;
  // A watch can stay open after the merge of its PR. A done watch shows the done line instead.
  const prMerged = Boolean(shown?.prMergedAt && !shown.doneAt);
  // Null: the header shows no start actor.
  const startedBy = shown?.startedBy ?? null;
  const startedVia = shown?.startedVia ?? null;
  const issue = shown?.issue ?? null;
  // A new header for each key, so the data of an old key does not show.
  if (issue)
    return (
      <IssueHeader key={issue} issue={issue} titleLine prUrl={prUrl} prMerged={prMerged} underTitle={doneLine}>
        {startedBy && (
          <p className="card-meta">
            <span>Started {startedWords(startedBy, startedVia)}</span>
          </p>
        )}
        {children}
      </IssueHeader>
    );
  return (
    <header className="watch-header">
      <div className="title-line">
        <h1 id="page-title">Watch</h1>
        {prUrl && <PrIconLink url={prUrl} />}
        {prUrl && prMerged && <PrMergedBadge />}
      </div>
      {doneLine}
      {shown && (
        <p className="card-meta">
          <span>
            Started {startedBy && <>{startedWords(startedBy, startedVia)} </>}
            <Time at={shown.createdAt} />
          </span>
        </p>
      )}
      {children}
    </header>
  );
}
