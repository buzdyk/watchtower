import { createHash } from "node:crypto";
import {
  isClosed,
  Team,
  type Client,
  type DocPublishStep,
  type DraftDoc,
  type EpicMember,
  type PublishStep,
  SCOPED_STATUS,
  type ScopingDraft,
  type Wakeup,
} from "@watchtower/contract";
import { LinearDeletedIdError, type LinearIssue, type LinearPort } from "./linear.ts";

// A new child starts in Backlog. Step 4 moves it to Todo with the other docs.
const NEW_STATUS = "Backlog";
const CANCELED_STATUS = "Canceled";
// Step 4 moves an issue to Todo only from these statuses. An issue in Todo, In Progress or a later status
// keeps it: the publish does not move work back.
const SCOPED_FROM = new Set([NEW_STATUS, "Scoping"]);
// A cancel moves an issue to Canceled only from these statuses. Work that started does not get canceled.
const CANCEL_FROM = new Set([NEW_STATUS, "Scoping", "Todo"]);

// A UUID v4 from the sha256 of the seed: the same seed gives the same id. Linear reads it as the id of a new issue,
// and createIssue gives the issue with the id when Linear has one, so a retry makes no second issue.
export function stableIssueId(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const h = hex.join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Linear reads the issue as a UUID v4. A retry of step 1 gets the same id, so Linear makes no second
// issue when it created the issue and the runner lost the response. The id has no run: a doc ref of the
// root is one issue in Linear, also after a later run takes the draft.
export function publishId(root: string, ref: string): string {
  return stableIssueId(`draft:${root}:${ref}`);
}

// The epic as Linear has it now: the root first, then its children.
export async function readEpic(linear: LinearPort, root: string): Promise<LinearIssue[]> {
  const [issue, children] = await Promise.all([linear.getIssue(root), linear.children(root)]);
  return [issue, ...children];
}

// The hash of the text that a publish writes over: the title and the description.
export function textHash({ title, description }: { title: string; description: string }): string {
  return createHash("sha256").update(`${title}\n${description}`).digest("hex");
}

// The member of a draft for the issue as the run reads it.
export function epicMember(issue: LinearIssue): EpicMember {
  return { key: issue.key, updatedAt: issue.updatedAt, textHash: textHash(issue) };
}

const later = (a: string, b: string | null) => (b !== null && Date.parse(b) > Date.parse(a) ? b : a);

// The issues that changed in Linear after the run read them, and the children that came into the epic
// or left it. A member counts when its title or description differs from the read, or it is archived or
// trashed. Comments, relations, status changes and saves with the same text do not count. A write of this
// publish puts the hash of its text on the member, so the check of the next click sees an edit after the
// write. A member of an old draft has no hash, so it counts when its updatedAt moved, and it is not checked
// when this publish wrote or moved its issue. The next turn opens the draft again with hashes.
export function changedIssues(draft: ScopingDraft, epic: LinearIssue[]): string[] {
  const current = new Map(epic.map((i) => [i.key, i]));
  const docs = new Map(draft.docs.map((d) => [d.ref, d]));
  const members = new Set(draft.members.map((m) => m.key));
  const created = new Set(draft.docs.flatMap((d) => (d.linearKey ? [d.linearKey] : [])));
  const out: string[] = [];
  for (const m of draft.members) {
    // A member can be the issue that step 1 made for a "new-" doc: that doc holds the writes to it.
    const doc = docs.get(m.key) ?? draft.docs.find((d) => d.linearKey === m.key);
    if (m.textHash === null && doc && (doc.writtenAt !== null || doc.publishedAt !== null)) continue;
    const now = current.get(m.key);
    if (now === undefined || now.archived) out.push(m.key);
    else if (m.textHash !== null) {
      if (textHash(now) !== m.textHash) out.push(m.key);
    } else {
      // A kept doc of an earlier run has an older linearUpdatedAt than the member that the run read.
      if (Date.parse(now.updatedAt) > Date.parse(later(m.updatedAt, doc?.linearUpdatedAt ?? null))) out.push(m.key);
    }
  }
  for (const { key } of epic.slice(1)) if (!members.has(key) && !created.has(key)) out.push(key);
  // The issue of a "new-" doc that left the epic: deleted, archived or under another parent. A published doc
  // has no write left.
  const children = new Set(epic.slice(1).map((i) => i.key));
  for (const d of draft.docs) {
    if (d.linearKey && d.publishedAt === null && !children.has(d.linearKey) && !out.includes(d.linearKey)) out.push(d.linearKey);
  }
  return out;
}

export class PublishError extends Error {
  constructor(
    readonly step: PublishStep,
    readonly ref: string | null,
    cause: unknown,
    readonly changed: string[] = [],
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

// Publishes the draft of a scoping-complete wakeup to Linear, with no model call. Each step
// stores its result on the doc, so a retry skips the steps that are done. Throws a PublishError with the
// step that failed. Nothing is written when an issue changed in Linear after the run read it. Gives the draft with
// the result of each step.
export async function publishDraft(client: Client, linear: LinearPort, wakeup: Wakeup): Promise<ScopingDraft> {
  const root = wakeup.refId;
  let draft = await client.drafts.get(root);
  const { runId } = draft;
  // A new scoping run of the root took the draft after the click. Its turn can change the docs.
  if (runId !== wakeup.runId) {
    throw new PublishError("check", null, `Another run took the draft of ${root} after the click. Publish again.`);
  }
  const step = async <T>(name: PublishStep, ref: string | null, task: () => Promise<T>): Promise<T> => {
    try {
      return await task();
    } catch (err) {
      throw err instanceof PublishError ? err : new PublishError(name, ref, err);
    }
  };
  // linearUpdatedAt: the updatedAt of the issue after the write of the step.
  // textHash: the hash of the text that a write put in Linear, the new baseline of the drift check.
  type Out = { linearKey?: string; linearUpdatedAt?: string; textHash?: string };
  const mark = async (doc: DraftDoc, name: DocPublishStep, out: Out = {}) => {
    draft = await client.drafts.markDoc(root, doc.ref, { runId, step: name, ...out });
  };

  // The agent did not read the changes of the last check yet: a turn that ends with no error clears them.
  // This check is first, so that no other failure replaces the list of changes.
  const unread = draft.publishFailure?.changed ?? [];
  if (unread.length) {
    throw new PublishError("check", null, `${unread.join(", ")} changed in Linear after the run read the epic.`, unread);
  }

  // The API checked the problems and the questions at the click. A turn that ended after the click can have
  // saved a doc with problems or asked a question.
  const withProblems = draft.docs.filter((d) => d.problems.length > 0).map((d) => d.ref);
  if (withProblems.length) throw new PublishError("check", null, `${withProblems.join(", ")} has problems.`);
  const open = await step("check", null, () => client.questions.list({ issue: root, status: "open" }));
  if (open.length) throw new PublishError("check", null, `${root} has an open question.`);

  // A create that Linear did but the API did not store: the key goes on the doc, so the drift check does
  // not count the new child as a change of someone else, and step 1 skips the doc.
  for (const doc of draft.docs.filter((d) => d.action === "create" && d.linearKey === null)) {
    const key = await step("check", null, () => linear.findIssue(publishId(root, doc.ref)));
    if (key) await step("create", doc.ref, () => mark(doc, "create", { linearKey: key }));
  }

  // When no Linear write is left, the check has nothing to protect.
  let team: Team | undefined;
  let epic: LinearIssue[] = [];
  if (draft.docs.some((d) => d.publishedAt === null)) {
    epic = await step("check", null, () => readEpic(linear, root));
    // The user can close the root in Linear during the turn, before the sync stores the new status.
    const rootIssue = epic[0]!;
    if (isClosed(rootIssue)) {
      throw new PublishError(
        "check",
        root,
        `${root} is ${rootIssue.status || "closed"} in Linear. A publish writes only to an open issue: open ${root} again in Linear to publish.`,
      );
    }
    const changed = changedIssues(draft, epic);
    if (changed.length) {
      throw new PublishError("check", null, `${changed.join(", ")} changed in Linear after the run read the epic.`, changed);
    }
    team = await step("check", null, async () => Team.parse(epic[0]!.team));
    // The drift check does not count a new status, so someone can start an issue during the run.
    for (const doc of draft.docs.filter((d) => d.action === "cancel" && d.publishedAt === null)) {
      const key = doc.linearKey ?? doc.ref;
      const status = epic.find((i) => i.key === key)?.status;
      if (status !== undefined && status !== CANCELED_STATUS && !CANCEL_FROM.has(status)) {
        throw new PublishError(
          "check",
          doc.ref,
          `${key} is ${status} in Linear, and a cancel moves only an issue in Backlog, Scoping or Todo. Tell the agent to keep ${key}, or move it back in Linear.`,
        );
      }
    }
  }

  // 1. A new child under the root, with its title and spec.
  for (const doc of draft.docs.filter((d) => d.action === "create" && d.linearKey === null)) {
    await step("create", doc.ref, async () => {
      const key = await linear
        .createIssue({
          id: publishId(root, doc.ref),
          team: team!,
          title: doc.title,
          description: doc.markdown,
          status: NEW_STATUS,
          parent: root,
        })
        .catch((err: unknown) => {
          // The id comes from the ref, so each click fails again. A new ref gets a new id.
          if (!(err instanceof LinearDeletedIdError)) throw err;
          throw new Error(`${err.message} Save the doc of ${doc.ref} under a new ref, then drop ${doc.ref}.`);
        });
      // The mark has no "write": createIssue can return an issue of an earlier click with its old text, and
      // it does not return the text that Linear stored. Step 2 writes the title and the spec of the doc, and
      // gives the hash of the text that Linear stored.
      await mark(doc, "create", { linearKey: key });
    });
  }
  // The issue of a ref: the issue that step 1 made for a "new-" doc, also when the doc is a cancel now.
  const keyOf = (ref: string) => draft.docs.find((d) => d.ref === ref)?.linearKey ?? ref;

  // 2. The spec of each doc. A cancel has no spec, so the description of the issue stays.
  for (const doc of draft.docs.filter((d) => d.action !== "cancel" && d.writtenAt === null)) {
    await step("write", doc.ref, async () => {
      const key = keyOf(doc.ref);
      const title = doc.action === "create" ? doc.title : undefined;
      // The hash is of the text that Linear stored, not of the Markdown that the write sent: Linear can change
      // the Markdown, and the check of the next publish hashes the text that it reads from Linear.
      const { updatedAt: linearUpdatedAt, ...stored } = await linear.setDescription(key, doc.markdown, title);
      // A write with no title keeps the title that Linear has. When it is not the title that the check read,
      // someone changed the title after the check. Then the mark gives no hash: the member keeps the hash of
      // the read, and the next check counts the issue as changed. A create doc writes its own title.
      const own = title !== undefined || stored.title === epic.find((i) => i.key === key)?.title;
      await mark(doc, "write", { linearUpdatedAt, ...(own ? { textHash: textHash(stored) } : {}) });
    });
  }

  // 3. blockedBy as Linear relations.
  for (const doc of draft.docs.filter((d) => d.action !== "cancel" && d.relatedAt === null)) {
    await step("relate", doc.ref, async () => {
      if (!doc.blockedBy.length) return mark(doc, "relate");
      const linearUpdatedAt = await linear.setBlockedBy(keyOf(doc.ref), doc.blockedBy.map(keyOf));
      await mark(doc, "relate", { linearUpdatedAt });
    });
  }

  // 4. Canceled for a cancel, Todo for the other docs in Backlog or Scoping. The check read the status of
  // each issue. An issue that step 1 made is in Backlog.
  const statusOf = (key: string) => epic.find((i) => i.key === key)?.status ?? NEW_STATUS;
  for (const doc of draft.docs.filter((d) => d.publishedAt === null)) {
    await step("move", doc.ref, async () => {
      const key = keyOf(doc.ref);
      if (doc.action !== "cancel" && !SCOPED_FROM.has(statusOf(key))) return mark(doc, "move");
      const status = doc.action === "cancel" ? CANCELED_STATUS : SCOPED_STATUS;
      const linearUpdatedAt = await linear.setStatus(key, status);
      await mark(doc, "move", { linearUpdatedAt });
    });
  }

  // 5. The run ends done, then completedAt and the ack. When the ack fails, the wakeup stays, and the
  // next poll finds every step done.
  await step("complete", null, async () => {
    await client.runs.update(runId, { status: "done", error: null });
    await client.drafts.published(root, { runId, wakeupId: wakeup.id });
  });
  return draft;
}

// The issues that the publish of the draft gave a spec, for the dev runs after the publish: the children in
// blocked-by order, so that a blocker comes before the issues that it blocks. The order takes the blockedBy of the
// docs and the blockers in Linear, by key: Linear can have a relation that the draft does not have. With no such
// child, the root alone. A cancel is not a published issue. In a cycle, the doc of the cycle that comes first in the
// docs goes first. An issue that the cycle blocks still comes after its blocker.
export function publishedIssues(draft: ScopingDraft, blockers: ReadonlyMap<string, readonly string[]> = new Map()): string[] {
  const docs = draft.docs.filter((d) => d.action !== "cancel");
  const keyOf = (d: DraftDoc) => d.linearKey ?? d.ref;
  const children = docs.filter((d) => keyOf(d) !== draft.root);
  if (children.length === 0) return docs.some((d) => keyOf(d) === draft.root) ? [draft.root] : [];
  const keyOfRef = new Map(draft.docs.map((d) => [d.ref, keyOf(d)]));
  const keys = new Set(children.map(keyOf));
  const blockersOf = (d: DraftDoc) =>
    [...d.blockedBy.map((ref) => keyOfRef.get(ref) ?? ref), ...(blockers.get(keyOf(d)) ?? [])].filter((k) => keys.has(k));
  const out: string[] = [];
  let left = children;
  while (left.length) {
    const placed = new Set(out);
    const ready = left.filter((d) => blockersOf(d).every((k) => placed.has(k)));
    const next = ready.length ? ready : [inCycle(left, placed)];
    out.push(...next.map(keyOf));
    left = left.filter((d) => !next.includes(d));
  }
  return out;

  // When no doc is ready, each doc that is left has a blocker that is left. A walk along those blockers comes back
  // to a doc that it passed: that part of the walk is a cycle. Gives the doc of the cycle that comes first in the
  // docs.
  function inCycle(left: DraftDoc[], placed: ReadonlySet<string>): DraftDoc {
    const byKey = new Map(left.map((d) => [keyOf(d), d]));
    const walk: DraftDoc[] = [];
    let at = left[0]!;
    while (!walk.includes(at)) {
      walk.push(at);
      at = byKey.get(blockersOf(at).find((k) => !placed.has(k))!)!;
    }
    const cycle = walk.slice(walk.indexOf(at));
    return left.find((d) => cycle.includes(d))!;
  }
}

// The first message of the agent after a publish found changes in Linear: the issues as Linear has
// them now. left: the members that left the epic.
export function changedSection(changed: LinearIssue[], left: string[]): string[] {
  return [
    "The publish to Linear stopped: these issues changed in Linear after you read the epic. Read them, and save the docs again where the change matters. Then tell the user that the draft is ready to publish again.",
    "",
    ...changed.flatMap((i) => [
      `Issue: ${i.key} ${i.title}`,
      `Status: ${i.status}`,
      "",
      i.description.trim() || "The issue has no description.",
      "",
    ]),
    ...left.map((key) => `${key} is no longer a child of the epic. The draft drops its doc.`),
    ...(left.length ? [""] : []),
  ];
}
