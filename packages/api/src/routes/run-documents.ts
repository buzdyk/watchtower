import { desc, eq } from "drizzle-orm";
import type { PutRunDocument, RunDocument } from "@watchtower/contract";
import type { Reader, Store } from "../db/index.ts";
import { fields, runDocuments } from "../db/schema.ts";
import { now } from "../http.ts";
import { requireWatchRun } from "./owner.ts";
import { requireRun } from "../store/runs.ts";

// The run saved the Linear document. The first save makes the row with the action of the body. A later save
// changes title, url and updatedAt, and keeps the action, the issue and createdAt. 404 when the run does not exist.
export async function putRunDocument(tx: Store, runId: string, documentId: string, input: PutRunDocument): Promise<RunDocument> {
  // A chat run has no Linear write tools of the runner (ADR 0038).
  const run = requireWatchRun(await requireRun(tx, runId), "document");
  const at = now();
  const [row] = await tx
    .insert(runDocuments)
    .values({ runId: run.id, watchId: run.watchId, documentId, ...input, createdAt: at, updatedAt: at })
    .onConflictDoUpdate({
      target: [runDocuments.runId, runDocuments.documentId],
      set: { title: input.title, url: input.url, updatedAt: at },
    })
    .returning(fields(runDocuments));
  return row!;
}

// Newest updatedAt first. On a tie, the row of the later first save comes first: seq is set on the first save
// (the insert), and a later save does not change it.
const newestFirst = [desc(runDocuments.updatedAt), desc(runDocuments.seq)];

// The documents of the run. Newest updatedAt first.
export const listRunDocuments = (store: Reader, runId: string): Promise<RunDocument[]> =>
  store.select(fields(runDocuments)).from(runDocuments).where(eq(runDocuments.runId, runId)).orderBy(...newestFirst);

// The documents of each run of the watch. Newest updatedAt first.
export const listWatchDocuments = (store: Reader, watchId: string): Promise<RunDocument[]> =>
  store.select(fields(runDocuments)).from(runDocuments).where(eq(runDocuments.watchId, watchId)).orderBy(...newestFirst);
