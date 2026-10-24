import { useId } from "react";
import { ApiRequestError, type DraftDoc, type Question, type ScopingDraft } from "@watchtower/contract";
import type { WebClient } from "../client.tsx";
import { lineDiff } from "../diff.ts";
import { formatDate } from "../time.ts";

// The draft of the epic of a watch, and the open questions of its session and its issue. Null: the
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
  const [ofSession, ofIssue] = await Promise.all([
    client.questions.list({ sessionId: draft.sessionId, status: "open" }),
    client.questions.list({ issue: root, status: "open" }),
  ]);
  // A question of the session is also a question of the issue. Show it one time, oldest first.
  const byId = new Map([...ofSession, ...ofIssue].map((q) => [q.id, q]));
  const questions = [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { draft, questions };
}

// The parent spec first, then each child in the order of its first save. Only the agent changes the
// draft (ADR 0008), so the tab only shows it.
export function DraftPanel({ view }: { view: DraftView }) {
  const id = useId();
  if (!view) return <p className="state">No draft yet. A scoping run on the issue writes it.</p>;
  const { draft, questions } = view;
  const parent = draft.docs.find((d) => d.ref === draft.root);
  const children = draft.docs.filter((d) => d.ref !== draft.root);
  return (
    <div className="stack">
      <p className="card-meta">
        {draft.completedAt ? (
          <>
            <span className="badge badge-done">session done</span>
            <time dateTime={draft.completedAt}>{formatDate(draft.completedAt)}</time>
          </>
        ) : (
          <>
            <span className="badge badge-running">in progress</span>
            <time dateTime={draft.updatedAt}>{formatDate(draft.updatedAt)}</time>
          </>
        )}
      </p>
      <section aria-labelledby={`${id}-questions`}>
        <h2 id={`${id}-questions`} className="section-title">
          Open questions
        </h2>
        {questions.length === 0 ? (
          <p className="state">No open questions.</p>
        ) : (
          <ul className="stack">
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

function DocCard({ doc }: { doc: DraftDoc }) {
  const id = useId();
  return (
    <article className="card" aria-labelledby={`${id}-title`}>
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
// changed line, shows its markdown.
function Spec({ doc }: { doc: DraftDoc }) {
  const id = useId();
  const diff = doc.previous === null ? [] : lineDiff(doc.previous, doc.markdown);
  if (diff.every((line) => line.kind === "same")) {
    return <pre className="spec">{doc.markdown}</pre>;
  }
  return (
    <figure className="diff-figure" aria-labelledby={`${id}-caption`}>
      <figcaption id={`${id}-caption`} className="diff-caption">Changes in the last turn</figcaption>
      <pre className="spec diff">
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
