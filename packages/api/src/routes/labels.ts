import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, isNotNull, lt } from "drizzle-orm";
import { Hono } from "hono";
import { type ExchangeLabel, PutMark } from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { exchangeLabels, exchanges, fields } from "../db/schema.ts";
import { conflict, notFound, now, readBody } from "../http.ts";

// The labels of the exchanges (WT-401): what happened after the turn. A mark of the user on a closed exchange, and a
// finding label on the exchange that changed the file of a finding that the author fixes. No label uses Jev.

const isMark = (exchangeId: string) => and(eq(exchangeLabels.exchangeId, exchangeId), eq(exchangeLabels.source, "mark"));

async function requireExchange(store: Reader, id: string) {
  const row = await first(store.select({ id: exchanges.id, runId: exchanges.runId, endedAt: exchanges.endedAt }).from(exchanges).where(eq(exchanges.id, id)).limit(1));
  if (!row) throw notFound("exchange");
  return row;
}

// The labels of the run, by createdAt.
export async function listLabels(db: Reader, runId: string): Promise<ExchangeLabel[]> {
  return db.select(fields(exchangeLabels)).from(exchangeLabels).where(eq(exchangeLabels.runId, runId)).orderBy(asc(exchangeLabels.createdAt), asc(exchangeLabels.seq));
}

// A merge of the base: its files are the changes of the base, not of the agent.
const isMerge = (subject: string) => subject.startsWith("Merge ");

// The finding label of a fix answer: value missed, on the latest closed exchange of the watch that ended before the
// finding was made and has the path of the finding in the files of one of its commits. A merge of the base does not
// count. An exchange with commits null (not known) newer than the first match stops the search: it can be the exchange
// that changed the file, so no label. No match, or a label of the finding, writes no label.
export async function addFindingLabel(tx: Store, finding: { id: string; path: string; createdAt: string }, watchId: string) {
  const rows = await tx
    .select({ id: exchanges.id, runId: exchanges.runId, facts: exchanges.facts })
    .from(exchanges)
    .where(and(eq(exchanges.watchId, watchId), isNotNull(exchanges.endedAt), lt(exchanges.endedAt, finding.createdAt)))
    .orderBy(desc(exchanges.endedAt), desc(exchanges.seq));
  let match: (typeof rows)[number] | undefined;
  for (const r of rows) {
    const commits = r.facts?.commits;
    if (commits == null) return;
    if (commits.some((c) => !isMerge(c.subject) && c.files.includes(finding.path))) {
      match = r;
      break;
    }
  }
  if (!match) return;
  await tx
    .insert(exchangeLabels)
    .values({ id: randomUUID(), exchangeId: match.id, runId: match.runId, source: "finding", value: "missed", findingId: finding.id, createdAt: now() })
    .onConflictDoNothing({ target: exchangeLabels.findingId });
}

export function exchangeRoutes(db: Api) {
  return new Hono()
    // The mark of the user replaces the mark of the exchange. 409 on an open exchange: its turn has not ended.
    .put("/:id/mark", async (c) => {
      const { value } = await readBody(c, PutMark);
      const label = await db.write(async (tx) => {
        const exchange = await requireExchange(tx, c.req.param("id"));
        if (exchange.endedAt === null) throw conflict("the exchange is open");
        const createdAt = now();
        const [updated] = await tx.update(exchangeLabels).set({ value, createdAt }).where(isMark(exchange.id)).returning(fields(exchangeLabels));
        if (updated) return updated;
        const [inserted] = await tx
          .insert(exchangeLabels)
          .values({ id: randomUUID(), exchangeId: exchange.id, runId: exchange.runId, source: "mark", value, findingId: null, createdAt })
          .returning(fields(exchangeLabels));
        return inserted!;
      });
      return c.json(label satisfies ExchangeLabel);
    })
    // 204, also when the exchange has no mark.
    .delete("/:id/mark", async (c) => {
      await db.write(async (tx) => {
        const exchange = await requireExchange(tx, c.req.param("id"));
        await tx.delete(exchangeLabels).where(isMark(exchange.id));
      });
      return c.body(null, 204);
    });
}
