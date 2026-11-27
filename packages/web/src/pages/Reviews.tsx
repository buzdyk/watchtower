import { useId } from "react";
import type { Finding, FindingAnswer, FindingVerdict, Review, Run } from "@watchtower/contract";
import { IssueLink } from "../components/IssueLink.tsx";
import { Markdown } from "../components/Markdown.tsx";
import { Time } from "../components/Time.tsx";

// The repo and the number of a GitHub PR URL, or null for a URL that names no GitHub PR.
export function prOf(prUrl: string): { repo: string; pr: number } | null {
  const match = /^https:\/\/github\.com\/([^/\s?#]+\/[^/\s?#]+)\/pull\/([1-9]\d*)$/.exec(prUrl);
  return match ? { repo: match[1]!, pr: Number(match[2]) } : null;
}

// The findings that hold the PR: blocking, and with no answer or a disputed answer.
export const openBlockers = (reviews: Review[]): number =>
  reviews.reduce((sum, r) => sum + r.findings.filter((f) => f.severity === "blocking" && f.status === "open").length, 0);

const STATUS_BADGE: Record<Finding["status"], string> = { open: "badge-open", answered: "badge-waiting", accepted: "badge-done" };

// The review rounds of the PR of the watch, newest first, with their findings and the thread of each finding.
// runs: the runs of the watch, for the reviewer run and the shape of each round. inboxTab: the href of the Inbox tab,
// and onShowInbox selects it.
export function ReviewList({
  reviews,
  runs,
  inboxTab,
  onShowInbox,
}: {
  reviews: Review[];
  runs: Run[];
  inboxTab: string;
  onShowInbox: () => void;
}) {
  return (
    <ol className="stack" aria-label="Review rounds">
      {reviews.map((review, i) => (
        <li key={review.id}>
          <ReviewCard
            review={review}
            number={reviews.length - i}
            reviewer={runs.find((r) => r.id === review.reviewerRunId) ?? null}
            inboxTab={inboxTab}
            onShowInbox={onShowInbox}
          />
        </li>
      ))}
    </ol>
  );
}

function ReviewCard({
  review,
  number,
  reviewer,
  inboxTab,
  onShowInbox,
}: {
  review: Review;
  number: number;
  reviewer: Run | null;
  inboxTab: string;
  onShowInbox: () => void;
}) {
  const id = useId();
  const closed = review.coversSha !== null;
  return (
    <article className="row" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="card-title">
        Round {number}
      </h2>
      <p className="card-meta">
        <span className={`badge ${closed ? "badge-done" : "badge-open"}`}>{closed ? "Closed" : "Open"}</span>
        <span>Shape {reviewer?.handoffShape?.review ?? "unknown"}</span>
        {reviewer ? (
          <span>
            Reviewer {reviewer.kind ?? "run"} <Time at={reviewer.claimedAt ?? reviewer.createdAt} />
          </span>
        ) : (
          <span>
            Reviewer run <code>{review.reviewerRunId.slice(0, 8)}</code>
          </span>
        )}
      </p>
      <p className="card-meta">
        <span>
          Head <ShaLink repo={review.repo} sha={review.headSha} />
        </span>
        {review.coversSha && (
          <span>
            Covers <ShaLink repo={review.repo} sha={review.coversSha} />
          </span>
        )}
      </p>
      {review.findings.length === 0 ? (
        <p className="state">No findings.</p>
      ) : (
        <ol className="stack" aria-label="Findings">
          {review.findings.map((finding) => (
            <li key={finding.id}>
              <FindingCard finding={finding} review={review} inboxTab={inboxTab} onShowInbox={onShowInbox} />
            </li>
          ))}
        </ol>
      )}
    </article>
  );
}

function FindingCard({
  finding,
  review,
  inboxTab,
  onShowInbox,
}: {
  finding: Finding;
  review: Review;
  inboxTab: string;
  onShowInbox: () => void;
}) {
  const id = useId();
  const lines = finding.endLine === null ? `${finding.line}` : `${finding.line}-${finding.endLine}`;
  const place = `${finding.path}:${lines}`;
  // Only a line of the head has a link: a line of the base (side LEFT) is not in the file at the head of the round.
  const anchor = finding.endLine === null ? `#L${finding.line}` : `#L${finding.line}-L${finding.endLine}`;
  return (
    <article className="row" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="card-title">
        {finding.label}
      </h3>
      <p className="card-meta">
        <span className={`badge ${finding.severity === "blocking" ? "badge-failed" : ""}`}>{finding.severity}</span>
        <span className={`badge ${STATUS_BADGE[finding.status]}`}>{finding.status}</span>
        {finding.side === "RIGHT" ? (
          <a href={`https://github.com/${review.repo}/blob/${review.headSha}/${finding.path}${anchor}`} target="_blank" rel="noreferrer">
            <code>{place}</code>
          </a>
        ) : (
          <span>
            <code>{place}</code> (base)
          </span>
        )}
      </p>
      <section aria-label="Scenario">
        <h4>Scenario</h4>
        <Markdown text={finding.scenario} top={5} />
      </section>
      <section aria-label="Fix">
        <h4>Fix</h4>
        <Markdown text={finding.fix} top={5} />
      </section>
      {finding.pinningTest && (
        <p className="card-meta">
          <span>
            Pinning test <code>{finding.pinningTest}</code>
          </span>
        </p>
      )}
      <Thread finding={finding} repo={review.repo} inboxTab={inboxTab} onShowInbox={onShowInbox} />
    </article>
  );
}

type Post = { kind: "answer"; answer: FindingAnswer } | { kind: "verdict"; verdict: FindingVerdict };

const postAt = (p: Post) => (p.kind === "answer" ? p.answer.createdAt : p.verdict.createdAt);

// The answers and the verdicts of a finding in one list, oldest first. The sort is stable, so an answer stays before a
// verdict with the same time.
function Thread({ finding, repo, inboxTab, onShowInbox }: { finding: Finding; repo: string; inboxTab: string; onShowInbox: () => void }) {
  const posts: Post[] = [
    ...finding.answers.map((answer) => ({ kind: "answer" as const, answer })),
    ...finding.verdicts.map((verdict) => ({ kind: "verdict" as const, verdict })),
  ].sort((a, b) => Date.parse(postAt(a)) - Date.parse(postAt(b)));
  if (posts.length === 0) return null;
  return (
    <ol className="stack" aria-label={`Thread of ${finding.label}`}>
      {posts.map((post) =>
        post.kind === "answer" ? (
          <li key={post.answer.id}>
            <AnswerPost answer={post.answer} repo={repo} inboxTab={inboxTab} onShowInbox={onShowInbox} />
          </li>
        ) : (
          <li key={post.verdict.id}>
            <VerdictPost verdict={post.verdict} />
          </li>
        ),
      )}
    </ol>
  );
}

const TRIAGE: Record<FindingAnswer["triage"], string> = { fix: "Fix", answer: "Answer", file: "Filed" };

function AnswerPost({ answer, repo, inboxTab, onShowInbox }: { answer: FindingAnswer; repo: string; inboxTab: string; onShowInbox: () => void }) {
  return (
    <section className="row" aria-label={TRIAGE[answer.triage]}>
      <p className="card-meta">
        <span className="badge">{TRIAGE[answer.triage]}</span>
        <Time at={answer.createdAt} />
      </p>
      <Markdown text={answer.body} top={5} />
      {answer.triage === "fix" && (
        <p className="card-meta">
          {answer.fixedIn && (
            <span>
              Fixed in <ShaLink repo={repo} sha={answer.fixedIn} />
            </span>
          )}
          {answer.pinningTest && (
            <span>
              Pinning test <code>{answer.pinningTest}</code>
            </span>
          )}
        </p>
      )}
      {answer.triage === "file" && (
        <p className="card-meta">
          {answer.linkedIssue ? (
            <span>
              Issue <IssueLink issue={answer.linkedIssue} />
            </span>
          ) : (
            answer.extractionId && (
              <span>
                Extraction{" "}
                {answer.extractionStatus && <span className={`badge badge-${answer.extractionStatus}`}>{answer.extractionStatus}</span>}{" "}
                <a
                  href={inboxTab}
                  onClick={(event) => {
                    event.preventDefault();
                    onShowInbox();
                  }}
                >
                  Open the Inbox tab
                </a>
              </span>
            )
          )}
        </p>
      )}
    </section>
  );
}

function VerdictPost({ verdict }: { verdict: FindingVerdict }) {
  const word = verdict.verdict === "accepted" ? "Accepted" : "Disputed";
  return (
    <section className="row" aria-label={word}>
      <p className="card-meta">
        <span className={`badge ${verdict.verdict === "accepted" ? "badge-done" : "badge-failed"}`}>{word}</span>
        <Time at={verdict.createdAt} />
      </p>
      <Markdown text={verdict.body} top={5} />
    </section>
  );
}

function ShaLink({ repo, sha }: { repo: string; sha: string }) {
  return (
    <a href={`https://github.com/${repo}/commit/${sha}`} target="_blank" rel="noreferrer" aria-label={`Commit ${sha.slice(0, 7)}`}>
      <code title={sha}>{sha.slice(0, 7)}</code>
    </a>
  );
}
