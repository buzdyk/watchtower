import type { RunDocument, RunDocumentAction } from "@watchtower/contract";
import { formatDate } from "../time.ts";

const BADGE: Record<RunDocumentAction, string> = { created: "badge-create", updated: "badge-update" };

// One Linear document of the watch: the row of its last save, with the action of the watch on it.
type WatchDocument = RunDocument & { watchAction: RunDocumentAction };

// One line for each document, newest last save first. rows: the rows of each run, newest updatedAt first. A document
// is created when a run of the watch created it, and updated when each run only updated it.
export function watchDocuments(rows: RunDocument[]): WatchDocument[] {
  const byId = new Map<string, WatchDocument>();
  for (const row of rows) {
    const seen = byId.get(row.documentId);
    if (!seen) byId.set(row.documentId, { ...row, watchAction: row.action });
    else if (row.action === "created") seen.watchAction = "created";
  }
  return [...byId.values()];
}

// The Linear documents that the runs of the watch saved. It shows on each tab, as the PR does. A watch with no
// document shows no block. A failed load shows its error only when no earlier load gave the list.
export function DocumentList({ documents, error }: { documents: RunDocument[] | null; error: Error | null }) {
  if (!documents && error) {
    return (
      <section className="watch-documents" aria-label="Documents">
        <p className="state state-error" role="alert">
          Could not load the documents: {error.message}
        </p>
      </section>
    );
  }
  const list = watchDocuments(documents ?? []);
  if (list.length === 0) return null;
  return (
    <section className="watch-documents" aria-label="Documents">
      <h2 className="section-title">Documents</h2>
      <ul>
        {list.map((doc) => (
          <li key={doc.documentId} className="card-meta">
            <a href={doc.url} target="_blank" rel="noreferrer">
              {doc.title}
            </a>
            <span className={`badge ${BADGE[doc.watchAction]}`}>{doc.watchAction}</span>
            <time dateTime={doc.updatedAt}>{formatDate(doc.updatedAt)}</time>
          </li>
        ))}
      </ul>
    </section>
  );
}
