import { and, asc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  checkSpec,
  DraftSession,
  IssueKey,
  NewRef,
  OpenDraft,
  SaveDraftDocRequest,
  type DraftDoc,
  type ScopingDraft,
} from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { draftDocs, drafts } from "../db/schema.ts";
import { conflict, HttpError, notFound, now, readBody, validate } from "../http.ts";
import { requireSession } from "./sessions.ts";

type DraftRow = typeof drafts.$inferSelect;
type DocRow = typeof draftDocs.$inferSelect;

const invalid = (path: string, message: string) =>
  new HttpError(400, { error: "validation failed", issues: [{ path, message }] });

function toDoc({ root: _r, turn: _t, ...row }: DocRow): DraftDoc {
  return row;
}

function docRows(store: Store, root: string): DocRow[] {
  return store.select().from(draftDocs).where(eq(draftDocs.root, root)).orderBy(asc(sql`rowid`)).all();
}

function toDraft(store: Store, row: DraftRow): ScopingDraft {
  return { ...row, docs: docRows(store, row.root).map(toDoc) };
}

function findDraft(store: Store, root: string): DraftRow | undefined {
  return store.select().from(drafts).where(eq(drafts.root, root)).get();
}

// Throws 404 when the root has no draft, and 409 when another session holds the draft.
function requireOwnDraft(store: Store, root: string, sessionId: string): DraftRow {
  const draft = findDraft(store, root);
  if (!draft) throw notFound("draft");
  if (draft.sessionId !== sessionId) throw conflict("the draft belongs to another session");
  return draft;
}

function rootParam(value: string): string {
  return validate(IssueKey, value);
}

// The first blocker chain that comes back to its start, or null. edges: ref to the refs it is blocked by.
function findCycle(edges: Map<string, string[]>): string[] | null {
  const done = new Set<string>();
  const visit = (ref: string, path: string[]): string[] | null => {
    const at = path.indexOf(ref);
    if (at >= 0) return [...path.slice(at), ref];
    if (done.has(ref)) return null;
    for (const next of edges.get(ref) ?? []) {
      const cycle = visit(next, [...path, ref]);
      if (cycle) return cycle;
    }
    done.add(ref);
    return null;
  };
  for (const ref of edges.keys()) {
    const cycle = visit(ref, []);
    if (cycle) return cycle;
  }
  return null;
}

// Deletes the "update" and "cancel" docs of issues that are not in the members, and removes
// the refs that are not in the draft from the blockedBy of the other docs.
function pruneLeftMembers(store: Store, root: string, members: string[]) {
  const keys = new Set(members);
  const docs = docRows(store, root);
  const left = docs.filter((d) => d.action !== "create" && !keys.has(d.ref));
  for (const doc of left) {
    store.delete(draftDocs).where(and(eq(draftDocs.root, root), eq(draftDocs.ref, doc.ref))).run();
  }
  const known = new Set([...keys, ...docs.filter((d) => !left.includes(d)).map((d) => d.ref)]);
  for (const doc of docs) {
    if (left.includes(doc)) continue;
    const blockedBy = doc.blockedBy.filter((ref) => known.has(ref));
    if (blockedBy.length === doc.blockedBy.length) continue;
    store
      .update(draftDocs)
      .set({ blockedBy })
      .where(and(eq(draftDocs.root, root), eq(draftDocs.ref, doc.ref)))
      .run();
  }
}

export function draftRoutes(db: Db) {
  return new Hono()
    // Opens the draft of a scoping session. A draft from an earlier session keeps its docs.
    .post("/:root", async (c) => {
      const root = rootParam(c.req.param("root"));
      const { sessionId, members } = await readBody(c, OpenDraft);
      if (members[0]!.key !== root) throw invalid("members", "the first member must be the root");
      const draft = db.transaction((tx) => {
        requireSession(tx, sessionId);
        const at = now();
        const row = tx
          .insert(drafts)
          .values({ root, sessionId, members, completedAt: null, updatedAt: at })
          .onConflictDoUpdate({ target: drafts.root, set: { sessionId, members, completedAt: null, updatedAt: at } })
          .returning()
          .get();
        pruneLeftMembers(tx, root, members.map((m) => m.key));
        return toDraft(tx, row);
      });
      return c.json(draft satisfies ScopingDraft);
    })
    .get("/:root", (c) => {
      const root = rootParam(c.req.param("root"));
      const draft = findDraft(db, root);
      if (!draft) throw notFound("draft");
      return c.json(toDraft(db, draft) satisfies ScopingDraft);
    })
    .put("/:root/docs/:ref", async (c) => {
      const root = rootParam(c.req.param("root"));
      const { sessionId, turn, ...input } = await readBody(c, SaveDraftDocRequest);
      if (input.ref !== c.req.param("ref")) throw invalid("ref", "the ref of the body must be the ref of the path");
      const draft = db.transaction((tx) => {
        const draft = requireOwnDraft(tx, root, sessionId);
        const member = draft.members.find((m) => m.key === input.ref);
        if (input.action !== "create" && !member) throw invalid("ref", `${input.ref} is not in the epic`);
        if (input.action === "cancel" && input.ref === root) throw invalid("ref", "the root cannot be canceled");

        const docs = docRows(tx, root);
        const known = new Set([...draft.members.map((m) => m.key), ...docs.map((d) => d.ref), input.ref]);
        const unknown = input.blockedBy.filter((ref) => !known.has(ref));
        if (unknown.length) throw invalid("blockedBy", `not in the draft: ${unknown.join(", ")}`);
        const edges = new Map(docs.map((d) => [d.ref, d.blockedBy]));
        edges.set(input.ref, input.blockedBy);
        const cycle = findCycle(edges);
        if (cycle) throw invalid("blockedBy", `a cycle: ${cycle.join(" -> ")}`);

        const existing = docs.find((d) => d.ref === input.ref);
        // A cancel has no spec.
        const markdown = input.action === "cancel" ? "" : input.markdown;
        const values = {
          action: input.action,
          title: input.title,
          markdown,
          blockedBy: input.blockedBy,
          problems: input.action === "cancel" ? [] : checkSpec(markdown),
          linearUpdatedAt: member?.updatedAt ?? null,
          // The markdown from before the first save of this turn.
          previous: existing ? (existing.turn === turn ? existing.previous : existing.markdown) : null,
          turn,
        };
        tx.insert(draftDocs)
          .values({ root, ref: input.ref, linearKey: null, publishedAt: null, ...values })
          .onConflictDoUpdate({ target: [draftDocs.root, draftDocs.ref], set: values })
          .run();
        const row = tx.update(drafts).set({ updatedAt: now() }).where(eq(drafts.root, root)).returning().get();
        return toDraft(tx, row);
      });
      return c.json(draft satisfies ScopingDraft);
    })
    // Drops a proposed child. An issue of the epic gets a "cancel" doc instead.
    .delete("/:root/docs/:ref", async (c) => {
      const root = rootParam(c.req.param("root"));
      const ref = c.req.param("ref");
      const { sessionId } = await readBody(c, DraftSession);
      const draft = db.transaction((tx) => {
        requireOwnDraft(tx, root, sessionId);
        if (!NewRef.safeParse(ref).success) throw invalid("ref", 'only a "new-" ref can be dropped; cancel an issue');
        const docs = docRows(tx, root);
        if (!docs.some((d) => d.ref === ref)) throw notFound("draft doc");
        const blocked = docs.filter((d) => d.blockedBy.includes(ref)).map((d) => d.ref);
        if (blocked.length) throw invalid("ref", `${ref} blocks ${blocked.join(", ")}`);
        tx.delete(draftDocs).where(and(eq(draftDocs.root, root), eq(draftDocs.ref, ref))).run();
        const row = tx.update(drafts).set({ updatedAt: now() }).where(eq(drafts.root, root)).returning().get();
        return toDraft(tx, row);
      });
      return c.json(draft satisfies ScopingDraft);
    })
    // Sets completedAt of the draft.
    .post("/:root/complete", async (c) => {
      const root = rootParam(c.req.param("root"));
      const { sessionId } = await readBody(c, DraftSession);
      const draft = db.transaction((tx) => {
        requireOwnDraft(tx, root, sessionId);
        const at = now();
        const row = tx.update(drafts).set({ completedAt: at, updatedAt: at }).where(eq(drafts.root, root)).returning().get();
        return toDraft(tx, row);
      });
      return c.json(draft satisfies ScopingDraft);
    });
}
