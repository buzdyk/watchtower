import { and, asc, eq, gt, inArray, isNull, ne } from "drizzle-orm";
import { Hono } from "hono";
import {
  checkSpec,
  DraftRun,
  FailPublish,
  FinishPublish,
  isClosed,
  IssueKey,
  MarkDraftDoc,
  NewRef,
  OpenDraft,
  SaveDraftDocRequest,
  type DocPublishStep,
  type DraftDoc,
  type PublishFailure,
  type RunKind,
  type ScopingDraft,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { draftDocs, drafts, fields, issues, questions, type Row, runs, wakeups } from "../db/schema.ts";
import { conflict, HttpError, notFound, now, readBody, validate } from "../http.ts";
import { requireRunTeam } from "../row-team.ts";
import { active, requireNotStopped, requireRun } from "../store/runs.ts";
import { addWakeup } from "./wakeups.ts";
import { closePublishedParent } from "../store/watches.ts";

type DraftRow = typeof drafts.$inferSelect;
type DocRow = Row<typeof draftDocs>;

const invalid = (path: string, message: string) =>
  new HttpError(400, { error: "validation failed", issues: [{ path, message }] });

function toDoc({ root: _r, turn: _t, ...row }: DocRow): DraftDoc {
  return row;
}

function docRows(store: Reader, root: string): Promise<DocRow[]> {
  return store.select(fields(draftDocs)).from(draftDocs).where(eq(draftDocs.root, root)).orderBy(asc(draftDocs.seq));
}

// True while a scoping-complete wakeup of the root waits for the runner.
async function publishing(store: Reader, root: string): Promise<boolean> {
  const row = await first(
    store
      .select({ id: wakeups.id })
      .from(wakeups)
      .where(and(eq(wakeups.reason, "scoping-complete"), eq(wakeups.refId, root), isNull(wakeups.ackedAt)))
      .limit(1),
  );
  return row !== undefined;
}

// The noun of each later run kind, with its article.
const RUN_NOUN: Partial<Record<RunKind, string>> = { dev: "a dev", handoff: "a handoff", merge: "a merge", answer: "an answer" };

// Why the draft cannot publish any more, or null. The work of the issue went on without the publish: the
// issue is closed, or a dev, handoff, merge or answer run on the root started after the scoping run of the
// draft. The seq gives the order of the runs.
async function outdated(store: Reader, row: DraftRow): Promise<string | null> {
  if (row.completedAt) return null;
  const issue = await first(store.select().from(issues).where(eq(issues.key, row.root)).limit(1));
  if (issue && isClosed(issue)) return `${row.root} is ${issue.status} in Linear`;
  const draftRun = store.select({ seq: runs.seq }).from(runs).where(eq(runs.id, row.runId));
  const later = await first(
    store
      .select({ kind: runs.kind })
      .from(runs)
      .where(and(eq(runs.issue, row.root), inArray(runs.kind, ["dev", "handoff", "merge", "answer"]), gt(runs.seq, draftRun)))
      .orderBy(asc(runs.seq))
      .limit(1),
  );
  return later?.kind ? `${RUN_NOUN[later.kind]} run on ${row.root} started after the scoping run` : null;
}

async function toDraft(store: Reader, row: DraftRow): Promise<ScopingDraft> {
  return {
    ...row,
    docs: (await docRows(store, row.root)).map(toDoc),
    publishing: await publishing(store, row.root),
    outdated: await outdated(store, row),
  };
}

// The issues of a draft: its members, the issue of each doc of an issue key, and the issue that the publish
// made for a "new-" doc.
async function issuesOf(store: Reader, row: DraftRow): Promise<Set<string>> {
  const docs = (await docRows(store, row.root)).flatMap((d) => [NewRef.safeParse(d.ref).success ? null : d.ref, d.linearKey]);
  return new Set([...row.members.map((m) => m.key), ...docs.filter((key): key is string => key !== null)]);
}

// Throws 409 when an issue of the draft is the root of another draft that is not published and whose run is
// active. The publish of the parent first would move the child to Todo and write its spec, and the draft of
// the child would then write the child again. The child can publish first: its publish changes only its own
// issues. A draft whose run is done or failed does not block. It blocks again when its run becomes active
// again, or when a new scoping run on the child opens the draft again.
async function requireNoChildDraft(store: Reader, row: DraftRow) {
  const own = await issuesOf(store, row);
  const others = await store
    .select({ root: drafts.root })
    .from(drafts)
    .innerJoin(runs, eq(runs.id, drafts.runId))
    .where(and(ne(drafts.root, row.root), isNull(drafts.completedAt), inArray(runs.status, active)));
  const child = others.find((other) => own.has(other.root));
  if (child) throw conflict(`${child.root} has its own draft that is not published: publish it first`);
}

// The column of a doc that stores the result of each publish step.
const STEP_COLUMN = {
  create: "linearKey",
  write: "writtenAt",
  relate: "relatedAt",
  move: "publishedAt",
} as const satisfies Record<DocPublishStep, keyof DocRow>;

// Acks the scoping-complete wakeup of the publish. 409 when it is acked: the publish ended.
async function endPublish(store: Store, root: string, wakeupId: string) {
  const [acked] = await store
    .update(wakeups)
    .set({ ackedAt: now() })
    .where(
      and(
        eq(wakeups.id, wakeupId),
        eq(wakeups.reason, "scoping-complete"),
        eq(wakeups.refId, root),
        isNull(wakeups.ackedAt),
      ),
    )
    .returning({ id: wakeups.id });
  if (!acked) throw conflict("the publish of the wakeup already ended");
}

// Ends each publish of a draft of the run that waits for the runner (a scoping-complete wakeup of the run), as a
// failure that the runner reports (POST /drafts/:root/publish/fail): the draft stores the failure with the error, and
// the wakeup is acked. A step of the runner after this gets 409.
export async function failPublishesOf(store: Store, runId: string, error: string) {
  const ended = await store
    .update(wakeups)
    .set({ ackedAt: now() })
    .where(and(eq(wakeups.runId, runId), eq(wakeups.reason, "scoping-complete"), isNull(wakeups.ackedAt)))
    .returning({ root: wakeups.refId });
  const failure: PublishFailure = { step: "check", ref: null, error, changed: [] };
  for (const { root } of ended) await store.update(drafts).set({ publishFailure: failure }).where(eq(drafts.root, root));
}

// With lock, the select locks the row of the draft until the end of the transaction (FOR UPDATE). Another
// transaction that writes the row waits for the lock.
function findDraft(store: Reader, root: string, { lock = false } = {}): Promise<DraftRow | undefined> {
  const query = store.select().from(drafts).where(eq(drafts.root, root)).limit(1);
  return first(lock ? query.for("update") : query);
}

// Throws 404 when the root has no draft, and 409 when another run holds the draft.
async function requireOwnDraft(store: Reader, root: string, runId: string, { lock = false } = {}): Promise<DraftRow> {
  const draft = await findDraft(store, root, { lock });
  if (!draft) throw notFound("draft");
  if (draft.runId !== runId) throw conflict("the draft belongs to another run");
  return draft;
}

// requireOwnDraft, and 409 when the publish ended: Linear holds the epic, and a change of the draft
// reaches Linear only after a new scoping run opens the draft.
async function requireOpenDraft(store: Store, root: string, runId: string): Promise<DraftRow> {
  const draft = await requireOwnDraft(store, root, runId);
  if (draft.completedAt) throw conflict("the draft is published: Linear holds the epic");
  return draft;
}

// The later of two Linear timestamps. Null when both are null.
function later(a: string | null, b: string | null): string | null {
  if (a === null || b === null) return a ?? b;
  return Date.parse(b) > Date.parse(a) ? b : a;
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

// Deletes the docs of issue keys that are not in the members, and the "new-" docs whose issue in Linear is
// not in the members. Removes the refs that are not in the draft from the blockedBy of the other docs.
async function pruneLeftMembers(store: Store, root: string, members: string[]) {
  const keys = new Set(members);
  const docs = await docRows(store, root);
  // A "new-" doc stays while its issue is in the epic, or while it has no issue.
  const left = docs.filter((d) =>
    NewRef.safeParse(d.ref).success ? d.linearKey !== null && !keys.has(d.linearKey) : !keys.has(d.ref),
  );
  for (const doc of left) {
    await store.delete(draftDocs).where(and(eq(draftDocs.root, root), eq(draftDocs.ref, doc.ref)));
  }
  const known = new Set([...keys, ...docs.filter((d) => !left.includes(d)).map((d) => d.ref)]);
  for (const doc of docs) {
    if (left.includes(doc)) continue;
    const blockedBy = doc.blockedBy.filter((ref) => known.has(ref));
    if (blockedBy.length === doc.blockedBy.length) continue;
    await store
      .update(draftDocs)
      .set({ blockedBy })
      .where(and(eq(draftDocs.root, root), eq(draftDocs.ref, doc.ref)));
  }
}

export function draftRoutes(db: Api) {
  return new Hono()
    // Opens the draft of a scoping run. A draft from an earlier run keeps its docs.
    .post("/:root", async (c) => {
      const root = rootParam(c.req.param("root"));
      const { runId, members } = await readBody(c, OpenDraft);
      if (members[0]!.key !== root) throw invalid("members", "the first member must be the root");
      const draft = await db.write(async (tx) => {
        // A team token opens a draft only for a run of its team (docs/team-tokens.md).
        await requireRunTeam(c, tx, runId);
        await requireRun(tx, runId);
        const at = now();
        // A new run reads the epic at its start, so its open clears the failure. The run of the draft opens
        // it again before the turn that reads the changes: the failure stays until that turn ends.
        const before = await findDraft(tx, root);
        const publishFailure = before?.runId === runId ? before.publishFailure : null;
        const [row] = await tx
          .insert(drafts)
          .values({ root, runId, members, completedAt: null, updatedAt: at, publishFailure })
          .onConflictDoUpdate({
            target: drafts.root,
            set: { runId, members, completedAt: null, updatedAt: at, publishFailure },
          })
          .returning();
        await pruneLeftMembers(tx, root, members.map((m) => m.key));
        return toDraft(tx, row!);
      });
      return c.json(draft satisfies ScopingDraft);
    })
    .get("/:root", async (c) => {
      const root = rootParam(c.req.param("root"));
      const draft = await findDraft(db, root);
      if (!draft) throw notFound("draft");
      return c.json((await toDraft(db, draft)) satisfies ScopingDraft);
    })
    .put("/:root/docs/:ref", async (c) => {
      const root = rootParam(c.req.param("root"));
      const { runId, turn, ...input } = await readBody(c, SaveDraftDocRequest);
      if (input.ref !== c.req.param("ref")) throw invalid("ref", "the ref of the body must be the ref of the path");
      const draft = await db.write(async (tx) => {
        await requireRunTeam(c, tx, runId);
        const draft = await requireOpenDraft(tx, root, runId);
        const docs = await docRows(tx, root);
        const existing = docs.find((d) => d.ref === input.ref);
        const member = draft.members.find((m) => m.key === input.ref);
        if (NewRef.safeParse(input.ref).success) {
          // A cancel of a proposed child moves the issue that the publish made for it. With no issue, a drop
          // removes the child.
          if (input.action === "cancel" && !existing?.linearKey) {
            throw invalid("ref", `${input.ref} is not in Linear: drop it`);
          }
        } else if (!member) {
          throw invalid("ref", `${input.ref} is not in the epic`);
        }
        if (input.action === "cancel" && input.ref === root) throw invalid("ref", "the root cannot be canceled");

        // The issue that the publish made for a "new-" doc: a second doc of its key would write it twice.
        const holder = docs.find((d) => NewRef.safeParse(d.ref).success && d.linearKey === input.ref);
        if (holder) throw invalid("ref", `${input.ref} is the issue of ${holder.ref}: save ${holder.ref}`);
        // A blocker by its Linear key is the "new-" doc of that issue: the checks count both refs as one.
        const docOf = new Map(docs.flatMap((d) => (NewRef.safeParse(d.ref).success && d.linearKey ? [[d.linearKey, d.ref]] : [])));
        const mapped = (refs: string[]) => [...new Set(refs.map((ref) => docOf.get(ref) ?? ref))];
        // The publish relates no canceled issue: a cancel has no blockers.
        const blockedBy = input.action === "cancel" ? [] : mapped(input.blockedBy);
        const known = new Set([...draft.members.map((m) => m.key), ...docs.map((d) => d.ref), input.ref]);
        const unknown = blockedBy.filter((ref) => !known.has(ref));
        if (unknown.length) throw invalid("blockedBy", `not in the draft: ${unknown.join(", ")}`);
        // The publish relates no issue to a canceled issue.
        const canceled = blockedBy.filter((ref) => ref !== input.ref && docs.find((d) => d.ref === ref)?.action === "cancel");
        if (canceled.length) {
          const refs = canceled.length === 1 ? `${canceled[0]} is` : `${canceled.slice(0, -1).join(", ")} and ${canceled.at(-1)} are`;
          throw invalid("blockedBy", `${refs} canceled`);
        }
        // A cancel doc has no edges, also an old row with blockers.
        const edges = new Map(docs.map((d) => [d.ref, d.action === "cancel" ? [] : mapped(d.blockedBy)]));
        edges.set(input.ref, blockedBy);
        if (input.action === "cancel") {
          const blocked = [...edges].filter(([ref, refs]) => ref !== input.ref && refs.includes(input.ref)).map(([ref]) => ref);
          if (blocked.length) throw invalid("ref", `${input.ref} blocks ${blocked.join(", ")}`);
        }
        const cycle = findCycle(edges);
        if (cycle) throw invalid("blockedBy", `a cycle: ${cycle.join(" -> ")}`);

        // A cancel has no spec.
        const markdown = input.action === "cancel" ? "" : input.markdown;
        const values = {
          action: input.action,
          title: input.title,
          markdown,
          blockedBy,
          problems: input.action === "cancel" ? [] : checkSpec(markdown),
          // A write of the publish to the issue is later than the read of the run.
          linearUpdatedAt: later(member?.updatedAt ?? null, existing?.linearUpdatedAt ?? null),
          // The markdown from before the first save of this turn.
          previous: existing ? (existing.turn === turn ? existing.previous : existing.markdown) : null,
          turn,
          // The next publish writes the doc again. A created issue keeps its key.
          writtenAt: null,
          relatedAt: null,
          publishedAt: null,
        };
        await tx
          .insert(draftDocs)
          .values({ root, ref: input.ref, linearKey: null, ...values })
          .onConflictDoUpdate({ target: [draftDocs.root, draftDocs.ref], set: values });
        const [row] = await tx.update(drafts).set({ updatedAt: now() }).where(eq(drafts.root, root)).returning();
        return toDraft(tx, row!);
      });
      return c.json(draft satisfies ScopingDraft);
    })
    // Drops a proposed child. An issue of the epic, and a proposed child that the publish made in Linear, get a
    // "cancel" doc instead.
    .delete("/:root/docs/:ref", async (c) => {
      const root = rootParam(c.req.param("root"));
      const ref = c.req.param("ref");
      const { runId } = await readBody(c, DraftRun);
      const draft = await db.write(async (tx) => {
        await requireRunTeam(c, tx, runId);
        await requireOpenDraft(tx, root, runId);
        if (!NewRef.safeParse(ref).success) throw invalid("ref", 'only a "new-" ref can be dropped; cancel an issue');
        const docs = await docRows(tx, root);
        const doc = docs.find((d) => d.ref === ref);
        if (!doc) throw notFound("draft doc");
        // A drop leaves the issue in Linear. A cancel moves it to Canceled.
        if (doc.linearKey) throw conflict(`${doc.linearKey} is in Linear: save ${ref} with the action cancel`);
        const blocked = docs.filter((d) => d.blockedBy.includes(ref)).map((d) => d.ref);
        if (blocked.length) throw invalid("ref", `${ref} blocks ${blocked.join(", ")}`);
        await tx.delete(draftDocs).where(and(eq(draftDocs.root, root), eq(draftDocs.ref, ref)));
        const [row] = await tx.update(drafts).set({ updatedAt: now() }).where(eq(drafts.root, root)).returning();
        return toDraft(tx, row!);
      });
      return c.json(draft satisfies ScopingDraft);
    })
    // The user publishes the draft to Linear. The runner does the publish, with no model call.
    .post("/:root/complete", async (c) => {
      const root = rootParam(c.req.param("root"));
      const draft = await db.write(async (tx) => {
        const draft = await findDraft(tx, root);
        if (!draft) throw notFound("draft");
        if (draft.completedAt) throw conflict("the draft is published: Linear holds the epic");
        if (await publishing(tx, root)) throw conflict("a publish of the draft waits for the runner");
        // The runner publishes the draft with the run of the draft: a stopped run gets no wakeup.
        requireNotStopped(await requireRun(tx, draft.runId));
        const stale = await outdated(tx, draft);
        if (stale) throw conflict(`the draft is out of date: ${stale}`);
        const docs = await docRows(tx, root);
        // A publish moves an issue out of Scoping only with a spec in its description (ADR 0003).
        if (!docs.some((d) => d.ref === root)) throw conflict(`ask the agent for the spec of ${root} first`);
        const withProblems = docs.filter((d) => d.problems.length > 0);
        if (withProblems.length) {
          throw new HttpError(409, {
            error: `fix the problems of ${withProblems.map((d) => d.ref).join(", ")}`,
            issues: withProblems.flatMap((d) => d.problems.map((message) => ({ path: d.ref, message }))),
          });
        }
        // An open question of the root, from any run, stops the publish.
        const open = await tx
          .select({ id: questions.id })
          .from(questions)
          .where(and(eq(questions.issue, root), eq(questions.status, "open")));
        if (open.length) throw conflict(`answer the open questions of ${root} first`);
        await requireNoChildDraft(tx, draft);
        // The changes that the agent did not read yet stay: the publish stops on them again.
        const publishFailure = draft.publishFailure?.changed.length ? draft.publishFailure : null;
        const [row] = await tx.update(drafts).set({ publishFailure }).where(eq(drafts.root, root)).returning();
        await addWakeup(tx, { reason: "scoping-complete", runId: draft.runId, refId: root });
        return toDraft(tx, row!);
      });
      return c.json(draft satisfies ScopingDraft, 202);
    })
    // The runner stores the result of a publish step on the doc.
    .post("/:root/docs/:ref/publish", async (c) => {
      const root = rootParam(c.req.param("root"));
      const ref = c.req.param("ref");
      const { runId, step, linearKey, linearUpdatedAt, textHash } = await readBody(c, MarkDraftDoc);
      const draft = await db.write(async (tx) => {
        // The mark writes all the members back, so the members of an open of the draft at the same time must
        // not get lost. With the lock, an open that comes after the select waits and writes its members last.
        // An open that writes first makes the select wait, and the mark then reads the members of the open.
        // The write lock already runs the writes one at a time (ADR 0014). The row lock keeps the mark safe
        // also for a write that does not take the write lock.
        await requireRunTeam(c, tx, runId);
        const row = await requireOwnDraft(tx, root, runId, { lock: true });
        // A step after the end of the publish gets 409: the user stopped the run, the issue left its team
        // (failPublishesOf), or the runner reported the end. The runner then stops its steps.
        requireNotStopped(await requireRun(tx, runId));
        if (!(await publishing(tx, root))) throw conflict("the publish of the draft ended");
        const value = step === "create" ? linearKey! : now();
        const [doc] = await tx
          .update(draftDocs)
          .set({ [STEP_COLUMN[step]]: value, ...(linearUpdatedAt ? { linearUpdatedAt } : {}) })
          .where(and(eq(draftDocs.root, root), eq(draftDocs.ref, ref)))
          .returning({ ref: draftDocs.ref, linearKey: draftDocs.linearKey });
        if (!doc) throw notFound("draft doc");
        // The text of the write is the text in Linear now: the drift check of the next publish compares
        // against it, also after a save of the doc sets writtenAt to null. The member of a "new-" doc is the
        // issue that the publish made for it. A draft that has no member for the issue keeps its members.
        const key = NewRef.safeParse(doc.ref).success ? doc.linearKey : doc.ref;
        if (textHash && row.members.some((m) => m.key === key)) {
          const members = row.members.map((m) => (m.key === key ? { ...m, textHash } : m));
          await tx.update(drafts).set({ members }).where(eq(drafts.root, root));
        }
        return toDraft(tx, (await findDraft(tx, root))!);
      });
      return c.json(draft satisfies ScopingDraft);
    })
    // The publish stopped: the runner stores why and acks the wakeup. A new publish goes on from the step.
    .post("/:root/publish/fail", async (c) => {
      const root = rootParam(c.req.param("root"));
      const { runId, wakeupId, failure } = await readBody(c, FailPublish);
      const draft = await db.write(async (tx) => {
        await requireRunTeam(c, tx, runId);
        await requireOwnDraft(tx, root, runId);
        await endPublish(tx, root, wakeupId);
        const [row] = await tx.update(drafts).set({ publishFailure: failure }).where(eq(drafts.root, root)).returning();
        return toDraft(tx, row!);
      });
      return c.json(draft satisfies ScopingDraft);
    })
    // The agent ended a turn that read the changes that stopped the publish. The next publish checks the
    // epic against the members of that turn.
    .post("/:root/publish/read", async (c) => {
      const root = rootParam(c.req.param("root"));
      const { runId } = await readBody(c, DraftRun);
      const draft = await db.write(async (tx) => {
        await requireRunTeam(c, tx, runId);
        await requireOwnDraft(tx, root, runId);
        const [row] = await tx.update(drafts).set({ publishFailure: null }).where(eq(drafts.root, root)).returning();
        return toDraft(tx, row!);
      });
      return c.json(draft satisfies ScopingDraft);
    })
    // Step 5 of the publish: completedAt, and the ack of the wakeup.
    .post("/:root/publish/done", async (c) => {
      const root = rootParam(c.req.param("root"));
      const { runId, wakeupId } = await readBody(c, FinishPublish);
      const draft = await db.write(async (tx) => {
        await requireRunTeam(c, tx, runId);
        await requireOwnDraft(tx, root, runId);
        await endPublish(tx, root, wakeupId);
        const at = now();
        const [row] = await tx
          .update(drafts)
          .set({ completedAt: at, updatedAt: at, publishFailure: null })
          .where(eq(drafts.root, root))
          .returning();
        // The watch of the run closes when its scoping run ended done and the draft has a published child
        // (closePublishedParent).
        const run = await requireRun(tx, runId);
        if (run.watchId) await closePublishedParent(tx, run.watchId, at);
        return toDraft(tx, row!);
      });
      return c.json(draft satisfies ScopingDraft);
    });
}
