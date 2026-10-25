import { NavLink } from "react-router";
import { useIssueTitle } from "../issueTitles.tsx";

export function issueUrl(issue: string): string {
  return `https://linear.app/vibegarage/issue/${issue}`;
}

// A watch can have no issue. It then shows "No issue", with no link.
// With withTitle, the title of the synced issue shows next to the key. A card that shows the title
// itself leaves it off.
export function IssueLink({ issue, withTitle = false }: { issue: string | null; withTitle?: boolean }) {
  if (!issue) return <span className="issue">No issue</span>;
  return (
    <>
      <NavLink className="issue" to={`/issues/${encodeURIComponent(issue)}`}>
        {issue}
      </NavLink>
      {withTitle && <IssueTitle issue={issue} />}
    </>
  );
}

// With no row for the issue in the store, the card shows only the key.
function IssueTitle({ issue }: { issue: string }) {
  const title = useIssueTitle(issue);
  return title ? <span className="issue-title">{title}</span> : null;
}
