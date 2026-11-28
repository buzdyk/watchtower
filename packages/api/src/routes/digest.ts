import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, lte, sql } from "drizzle-orm";
import type { Digest, DigestItem, DigestRun, QuestionOption } from "@watchtower/contract";
import type { Reader } from "../db/index.ts";
import { exchanges, messages, questions, runs } from "../db/schema.ts";
import { notFound } from "../http.ts";

// The label of the option with the key. The key itself when no option has it.
const labelOf = (options: QuestionOption[], key: string) => options.find((o) => o.key === key)?.label ?? key;

const fieldsOfQuestion = {
  runId: questions.runId,
  question: questions.question,
  options: questions.options,
  answerOptionKey: questions.answerOptionKey,
  answerText: questions.answerText,
  answeredBy: questions.answeredBy,
  answeredAt: questions.answeredAt,
  answeredVia: questions.answeredVia,
  createdAt: questions.createdAt,
};

// The digest of the watch (WT-948): the facts of the runs of the watch created before the run before, oldest first by
// at. 404 when the run before is not in the watch. The caller checks the watch.
export async function watchDigest(store: Reader, watchId: string, before: string): Promise<Digest> {
  const all = await store
    .select({ id: runs.id, kind: runs.kind, status: runs.status, statusAt: runs.statusAt, createdAt: runs.createdAt, handBack: runs.handBack })
    .from(runs)
    .where(eq(runs.watchId, watchId))
    .orderBy(asc(runs.createdAt), asc(runs.seq));
  const at = all.findIndex((run) => run.id === before);
  if (at === -1) throw notFound("run");
  const earlier = all.slice(0, at);
  const cutoff = all[at]!.createdAt;
  const ids = earlier.map((run) => run.id);
  const ref = (run: { id: string; kind: DigestRun["kind"] }): DigestRun => ({ id: run.id, kind: run.kind });

  // The newest commit of each exchange of the watch with commits that closed before the run before, in the order of the
  // end. The heads and the ends of the runs below read only these, as the replies read only the messages from before.
  // A write of an earlier run at the cutoff ms is before: insertRun checks for an active run under the global write lock,
  // so that write committed first. A user message at the cutoff ms stays after.
  const closed = await store
    .select({ runId: exchanges.runId, endedAt: exchanges.endedAt, facts: exchanges.facts })
    .from(exchanges)
    .where(and(eq(exchanges.watchId, watchId), isNotNull(exchanges.endedAt), lte(exchanges.endedAt, cutoff)))
    .orderBy(asc(exchanges.endedAt), asc(exchanges.seq));
  const heads = closed.flatMap(({ endedAt, facts }) => {
    const sha = facts?.commits?.at(-1)?.sha;
    return sha && endedAt ? [{ endedAt, sha }] : [];
  });
  // The end of the newest closed exchange of each run. A chat turn of an ended run keeps the statusAt of the end, but
  // its reply and its commits come at the end of its exchange.
  const lastEnd = new Map<string, string>();
  for (const { runId, endedAt } of closed) if (endedAt) lastEnd.set(runId, endedAt);
  const headAt = (time: string) => heads.findLast((h) => h.endedAt <= time)?.sha ?? null;

  // Each item gets its head after the sort.
  const items: DigestItem[] = [];
  const head = null;

  // The user messages of the watch from before the run before. Each gets the newest run created before it.
  const userMessages = await store
    .select({ text: messages.text, via: messages.via, createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.watchId, watchId), eq(messages.author, "user"), isNull(messages.withdrawnAt), lt(messages.createdAt, cutoff)))
    .orderBy(asc(messages.createdAt), asc(messages.seq));
  for (const m of userMessages) {
    const run = earlier.findLast((r) => r.createdAt < m.createdAt);
    items.push({ kind: "message", at: m.createdAt, head, run: run ? ref(run) : null, text: m.text, writer: m.via === "overseer" ? "overseer" : "user" });
  }

  if (ids.length > 0) {
    const kindOf = new Map(earlier.map((run) => [run.id, ref(run)]));
    // An answer of the user or the overseer, and a record_decision of the agent. An open question, and one that Watch
    // Tower closed, give no item. An answer after the run before gives no item.
    const answered = await store
      .select(fieldsOfQuestion)
      .from(questions)
      .where(and(inArray(questions.runId, ids), eq(questions.status, "answered"), lte(sql`coalesce(${questions.answeredAt}, ${questions.createdAt})`, cutoff)))
      .orderBy(asc(questions.createdAt), asc(questions.seq));
    for (const q of answered) {
      const run = kindOf.get(q.runId)!;
      const time = q.answeredAt ?? q.createdAt;
      if (q.answeredBy === "user" || q.answeredBy === "overseer") {
        const option = q.answerOptionKey === null ? null : labelOf(q.options, q.answerOptionKey);
        items.push({ kind: "answer", at: time, head, run, question: q.question, option, text: q.answerText, answeredBy: q.answeredBy, via: q.answeredVia ?? null });
      } else if (q.answeredBy === "agent") {
        const pick = q.answerOptionKey === null ? "" : labelOf(q.options, q.answerOptionKey);
        items.push({ kind: "decision", at: time, head, run, question: q.question, pick, reason: q.answerText ?? "" });
      }
    }

    // The last message of the main agent of each run from before the run before: no subagent and no note of the runner.
    const replies = await store
      .select({ runId: messages.runId, text: messages.text })
      .from(messages)
      .where(
        and(
          eq(messages.watchId, watchId),
          inArray(messages.runId, ids),
          eq(messages.author, "agent"),
          isNull(messages.subagentId),
          eq(messages.note, false),
          lte(messages.createdAt, cutoff),
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.seq));
    const lastReply = new Map<string, string>();
    for (const r of replies) if (r.runId && !lastReply.has(r.runId)) lastReply.set(r.runId, r.text);

    for (const run of earlier) {
      if (run.status === "done" || run.status === "failed") {
        const end = lastEnd.get(run.id);
        const time = end && end > run.statusAt ? end : run.statusAt;
        items.push({ kind: "run-end", at: time, head, run: ref(run), status: run.status, text: lastReply.get(run.id) ?? null });
      }
      if (run.handBack) {
        items.push({ kind: "hand-back", at: run.handBack.at, head, run: ref(run), reason: run.handBack.reason, gap: run.handBack.gap });
      }
    }
  }

  // A stable sort: items with the same at keep the order above.
  items.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return { items: items.map((item) => ({ ...item, head: headAt(item.at) })) };
}
