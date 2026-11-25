import { Link, NavLink } from "react-router";
import type { Question } from "@watchtower/contract";
import { useIssueTitle } from "../issueTitles.tsx";
import { ownerPath, teamOf } from "../owner.ts";
import { issuePath, teamPath, useTeam } from "../team.tsx";

export function issueUrl(issue: string): string {
  return `https://linear.app/vibegarage/issue/${issue}`;
}

// A watch can have no issue. It then shows "No issue", with no link.
// With withTitle, the title of the synced issue shows next to the key. A card that shows the title
// itself leaves it off. A card with a title of its own gives it as cardTitle: the issue title then
// shows only when it is not the same text.
export function IssueLink({
  issue,
  withTitle = false,
  cardTitle,
}: {
  issue: string | null;
  withTitle?: boolean;
  cardTitle?: string;
}) {
  if (!issue) return <span className="issue">No issue</span>;
  return (
    <>
      <NavLink className="issue" to={issuePath(issue)}>
        {issue}
      </NavLink>
      {withTitle && <IssueTitle issue={issue} cardTitle={cardTitle} />}
    </>
  );
}

// With no row for the issue in the store, the card shows only the key. The comparison ignores the
// spaces at the start and the end.
function IssueTitle({ issue, cardTitle }: { issue: string; cardTitle?: string }) {
  const title = useIssueTitle(issue);
  if (!title || title.trim() === cardTitle?.trim()) return null;
  return <span className="issue-title">{title}</span>;
}

// A question in a watch without an issue names the watch in place of the issue key, and links to it.
export function QuestionLink({ question, withTitle = false }: { question: Question; withTitle?: boolean }) {
  const team = useTeam();
  if (question.issue) return <IssueLink issue={question.issue} withTitle={withTitle} />;
  return (
    <Link className="issue" to={ownerPath(question, teamOf(question.issue)) ?? teamPath(team, "/watches")}>
      {question.chatId ? "Chat" : "Watch"}
    </Link>
  );
}
