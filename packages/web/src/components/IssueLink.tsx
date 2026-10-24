import { NavLink } from "react-router";

export function issueUrl(issue: string): string {
  return `https://linear.app/vibegarage/issue/${issue}`;
}

// A watch can have no issue. It then shows "No issue", with no link.
export function IssueLink({ issue }: { issue: string | null }) {
  if (!issue) return <span className="issue">No issue</span>;
  return (
    <NavLink className="issue" to={`/issues/${encodeURIComponent(issue)}`}>
      {issue}
    </NavLink>
  );
}
