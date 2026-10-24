import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { CreateSession, Session, UpdateSession } from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { sessions } from "../db/schema.ts";
import { notFound, now, readBody, validate } from "../http.ts";

const ListQuery = Session.pick({ status: true, issue: true }).partial();

export function requireSession(store: Store, id: string): Session {
  const row = store.select().from(sessions).where(eq(sessions.id, id)).get();
  if (!row) throw notFound("session");
  return row;
}

export function sessionRoutes(db: Db) {
  return new Hono()
    .post("/", async (c) => {
      const input = await readBody(c, CreateSession);
      const at = now();
      const row = db
        .insert(sessions)
        .values({
          id: randomUUID(),
          ...input,
          status: "running",
          sdkSessionId: null,
          createdAt: at,
          updatedAt: at,
          lastHeartbeatAt: at,
        })
        .returning()
        .get();
      return c.json(row satisfies Session, 201);
    })
    .get("/", (c) => {
      const { status, issue } = validate(ListQuery, c.req.query());
      const rows = db
        .select()
        .from(sessions)
        .where(
          and(
            status ? eq(sessions.status, status) : undefined,
            issue ? eq(sessions.issue, issue) : undefined,
          ),
        )
        .orderBy(desc(sessions.createdAt), desc(sql`rowid`))
        .all();
      return c.json(rows satisfies Session[]);
    })
    .get("/:id", (c) => c.json(requireSession(db, c.req.param("id"))))
    .patch("/:id", async (c) => {
      const input = await readBody(c, UpdateSession);
      return c.json(update(db, c.req.param("id"), { ...input, updatedAt: now() }));
    })
    .post("/:id/heartbeat", (c) => {
      const at = now();
      return c.json(update(db, c.req.param("id"), { lastHeartbeatAt: at, updatedAt: at }));
    });
}

function update(db: Db, id: string, values: Partial<typeof sessions.$inferInsert>): Session {
  const row = db.update(sessions).set(values).where(eq(sessions.id, id)).returning().get();
  if (!row) throw notFound("session");
  return row;
}
