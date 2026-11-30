import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { RecordSearch, type Search } from "@watchtower/contract";
import { type Api, first, type Reader } from "../db/index.ts";
import { fields, type Row, searches } from "../db/schema.ts";
import { conflict, now, readBody } from "../http.ts";
import { requireRowTeam, requireRunTeam } from "../row-team.ts";
import { byOwner, type Owner, ownerOf } from "./owner.ts";
import { isEnded, requireRun } from "../store/runs.ts";

type SearchRow = Row<typeof searches>;

const toSearch = ({ toolCallId: _t, ...row }: SearchRow): Search => row;

// The searches of the web of the runs of the watch or the chat, oldest first.
export async function listSearches(store: Reader, owner: Owner): Promise<Search[]> {
  const rows = await store
    .select(fields(searches))
    .from(searches)
    .where(byOwner(searches, owner))
    .orderBy(asc(searches.createdAt), asc(searches.seq));
  return rows.map(toSearch);
}

export function searchRoutes(db: Api) {
  // A search of the web goes on the watch or the chat of the run. A search of a run that ended gets 409.
  return new Hono().post("/", async (c) => {
    const input = await readBody(c, RecordSearch);
    const { row, repeat } = await db.write(async (tx) => {
      await requireRunTeam(c, tx, input.runId);
      // The agent sends a tool call again when the response was lost. That call gets the stored
      // row, also when the run ended now.
      if (input.toolCallId !== undefined) {
        const before = await first(tx.select(fields(searches)).from(searches).where(eq(searches.toolCallId, input.toolCallId)).limit(1));
        if (before) {
          await requireRowTeam(c, tx, "search", before.id);
          return { row: toSearch(before), repeat: true };
        }
      }
      const run = await requireRun(tx, input.runId);
      if (isEnded(run.status)) throw conflict(`the run is ${run.status}`);
      const [inserted] = await tx
        .insert(searches)
        .values({ id: randomUUID(), ...ownerOf(run), ...input, createdAt: now() })
        .returning(fields(searches));
      return { row: toSearch(inserted!), repeat: false };
    });
    return c.json(row satisfies Search, repeat ? 200 : 201);
  });
}
