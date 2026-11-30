import { useEffect, useId, useState } from "react";
import {
  ApiRequestError,
  type DraftDoc,
  type PublishFailure,
  type PublishStep,
  type Question,
  type ScopingDraft,
} from "@watchtower/contract";
import { useClient, type WebClient } from "../client.tsx";
import { useScrollBox } from "../components/scrollBox.ts";
import { lineDiff, type DiffLine } from "../diff.ts";
import { Time } from "../components/Time.tsx";
import { Markdown } from "../components/Markdown.tsx";

// The draft of the epic of a watch, and the open questions of its issue from all runs. Null: the
// issue has no draft yet.
export type DraftView = { draft: ScopingDraft; questions: Question[] } | null;

export async function loadDraft(client: WebClient, root: string): Promise<DraftView> {
  let draft: ScopingDraft;
  try {
    draft = await client.drafts.get(root);
  } catch (err) {
    if (err instanceof ApiRequestError && err.status === 404) return null;
    throw err;
  }
  // The questions of the run carry the issue, so the issue filter also gives them. Oldest first.
  const open = await client.questions.list({ issue: root, status: "open" });
  const questions = [...open].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { draft, questions };
}

// The parent spec first, then each child in the order of its first save. Only the agent changes the
// draft (ADR 0008). The user publishes it to Linear with "Scoping complete".
// onChange gets the draft that the publish request gave back.
export function DraftPanel({ view, onChange }: { view: DraftView; onChange?: (draft: ScopingDraft) => void }) {
  const id = useId();
  if (!view) return <p className="state">No draft yet. A scoping run on the issue writes it.</p>;
  const { draft, questions } = view;
  const parent = draft.docs.find((d) => d.ref === draft.root);
  const children = draft.docs.filter((d) => d.ref !== draft.root);
  return (
    <div className="stack stack-loose">
      <p className="card-meta">
        {draft.completedAt ? (
          <>
            <span className="badge badge-done">scoping done</span>
            <Time at={draft.completedAt} />
          </>
        ) : draft.outdated ? (
          <>
            <span className="badge">out of date</span>
            <Time at={draft.updatedAt} />
          </>
        ) : (
          <>
            <span className="badge badge-running">in progress</span>
            <Time at={draft.updatedAt} />
          </>
        )}
      </p>
      {/* The work went on without the publish, so the draft stays out of Linear. */}
      {!draft.completedAt && draft.outdated && (
        <p className="draft-publish-note">
          This draft is not published, and it cannot be: {draft.outdated}. A new scoping run on {draft.root} writes a new
          draft.
        </p>
      )}
      {!draft.completedAt && !draft.outdated && <Publish draft={draft} questions={questions} onChange={onChange} />}
      <section aria-labelledby={`${id}-questions`}>
        <h2 id={`${id}-questions`} className="section-title">
          Open questions
        </h2>
        {questions.length === 0 ? (
          <p className="state">No open questions.</p>
        ) : (
          <ul className="stack stack-loose">
            {questions.map((q) => (
              <li key={q.id}>{q.question}</li>
            ))}
          </ul>
        )}
      </section>
      <section aria-labelledby={`${id}-parent`}>
        <h2 id={`${id}-parent`} className="section-title">
          Parent
        </h2>
        {parent ? <DocCard doc={parent} /> : <p className="state">No spec for {draft.root} yet.</p>}
      </section>
      <section aria-labelledby={`${id}-children`}>
        <h2 id={`${id}-children`} className="section-title">
          Children
        </h2>
        {children.length === 0 ? (
          <p className="state">No children in the draft.</p>
        ) : (
          <ol className="stack">
            {children.map((d) => (
              <li key={d.ref}>
                <DocCard doc={d} />
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// What the publish does: the counts of the docs by action. A doc that an earlier publish moved is done.
export function publishSummary(docs: DraftDoc[]): string {
  const count = (action: DraftDoc["action"]) => docs.filter((d) => d.action === action && d.publishedAt === null).length;
  return `${count("update")} updated, ${count("create")} created, ${count("cancel")} canceled`;
}

const STEP_LABEL: Record<PublishStep, string> = {
  check: "the check of the epic in Linear",
  create: "step 1, create the issue",
  write: "step 2, write the description",
  relate: "step 3, set the blockers",
  move: "step 4, move the status",
  complete: "step 5, complete the draft",
};

function failureText(failure: PublishFailure): string {
  if (failure.step === "check" && failure.changed.length === 0) return `The publish wrote nothing: ${failure.error}`;
  if (failure.step === "check") {
    return `The publish wrote nothing: ${list(failure.changed)} changed in Linear after the run read the epic. The agent reads the changes with your next message.`;
  }
  const of = failure.ref ? ` of ${failure.ref}` : "";
  return `The publish stopped at ${STEP_LABEL[failure.step]}${of}: ${failure.error} Scoping complete goes on from that step.`;
}

function list(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

// "Scoping complete" publishes the whole epic to Linear. The runner does it with no model call. The
// button is disabled, with the reasons next to it, while the root has no spec, a doc has problems, a
// question is open or a publish waits for the runner. The API refuses the publish for the same reasons.
// The API also refuses it while a child has its own draft that is not published and whose run is active. The
// page has no data of the other drafts, so the error of the click shows that reason.
function Publish({
  draft,
  questions,
  onChange,
}: {
  draft: ScopingDraft;
  questions: Question[];
  onChange?: (draft: ScopingDraft) => void;
}) {
  const client = useClient();
  const id = useId();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const withProblems = draft.docs.filter((d) => d.problems.length > 0).map((d) => d.ref);
  const reasons = [
    // A publish moves an issue out of Scoping only with a spec in its description (ADR 0003).
    !draft.docs.some((d) => d.ref === draft.root) && `ask the agent for the spec of ${draft.root}`,
    withProblems.length > 0 && `fix the problems of ${list(withProblems)}`,
    questions.length > 0 &&
      `answer ${plural(questions.length, "open question", "open questions")}`,
  ].filter((r): r is string => Boolean(r));
  const blocked = reasons.length > 0;
  const failure = draft.publishing ? null : draft.publishFailure;
  // A load that shows new reasons or a new publish makes the error of the last click old.
  const key = `${reasons.join("|")}|${draft.publishing}`;
  useEffect(() => setError(null), [key]);

  const publish = async () => {
    setSending(true);
    setError(null);
    try {
      onChange?.(await client.drafts.complete(draft.root));
    } catch (err) {
      const body = err instanceof ApiRequestError ? err.body : null;
      const details = body?.issues?.map((i) => `${i.path}: ${i.message}`).join(" ") ?? "";
      setError([err instanceof Error ? err.message : String(err), details].filter(Boolean).join(". "));
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="draft-publish" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="section-title">
        Publish
      </h2>
      <p id={`${id}-summary`}>
        Scoping complete publishes the epic to Linear: {publishSummary(draft.docs)}. Then Linear holds the epic.
      </p>
      {blocked && (
        <p id={`${id}-reasons`} className="draft-publish-note">
          Scoping complete waits: {reasons.join("; ")}.
        </p>
      )}
      {/* One live region for the publish, so that a screen reader also reads the failure that a load shows. */}
      <p className={failure ? "state-error" : "visually-hidden"} role="status">
        {draft.publishing ? "The runner publishes the epic to Linear." : failure ? failureText(failure) : ""}
      </p>
      <button
        type="button"
        className="primary"
        disabled={sending || blocked || draft.publishing}
        aria-describedby={blocked ? `${id}-summary ${id}-reasons` : `${id}-summary`}
        onClick={publish}
      >
        {draft.publishing ? "Publishing…" : sending ? "Sending…" : "Scoping complete"}
      </button>
      {error && (
        <p className="state-error" role="alert">
          Could not publish the draft: {error}
        </p>
      )}
    </section>
  );
}

function DocCard({ doc }: { doc: DraftDoc }) {
  const id = useId();
  return (
    <article className="row" aria-labelledby={`${id}-title`}>
      <p className="card-meta">
        <span className={`badge badge-${doc.action}`}>{doc.action}</span>
        <span>{doc.ref}</span>
      </p>
      <h3 id={`${id}-title`} className="card-title">
        {doc.title}
      </h3>
      {doc.blockedBy.length > 0 && (
        <dl className="facts">
          <dt>Blocked by</dt>
          <dd>{doc.blockedBy.join(", ")}</dd>
        </dl>
      )}
      {doc.problems.length > 0 && (
        <ul className="state-error" aria-label="Problems">
          {doc.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {doc.action !== "cancel" && <Spec doc={doc} />}
    </article>
  );
}

// The diff from the markdown before the first save of the last turn. A new doc, or a doc with no
// changed line, shows its markdown rendered. Its headings start below the card title (h3).
function Spec({ doc }: { doc: DraftDoc }) {
  const diff = doc.previous === null ? [] : lineDiff(doc.previous, doc.markdown);
  if (diff.every((line) => line.kind === "same")) {
    return (
      <div className="spec-markdown">
        <Markdown text={doc.markdown} top={4} />
      </div>
    );
  }
  return <SpecDiff diff={diff} />;
}

function SpecDiff({ diff }: { diff: DiffLine[] }) {
  const id = useId();
  // .spec wraps its lines, so only a long word, for example a URL, makes the box scroll to the side.
  const box = useScrollBox<HTMLPreElement>("Changes");
  return (
    <figure className="diff-figure" aria-labelledby={`${id}-caption`}>
      <figcaption id={`${id}-caption`} className="diff-caption">Changes in the last turn</figcaption>
      <pre className="spec diff" {...box}>
        {diff.map((line, i) =>
          line.kind === "add" ? (
            <ins key={i}>{`+ ${line.text}`}</ins>
          ) : line.kind === "del" ? (
            <del key={i}>{`- ${line.text}`}</del>
          ) : (
            <span key={i}>{`  ${line.text}`}</span>
          ),
        )}
      </pre>
    </figure>
  );
}
