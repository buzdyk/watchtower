import { Link } from "react-router";

export function issueUrl(issue: string): string {
  return `https://linear.app/vibegarage/issue/${issue}`;
}

// Links to the issue page in Watch Tower. The issue page links to Linear.
export function IssueLink({ issue }: { issue: string }) {
  return (
    <Link className="issue" to={`/issues/${encodeURIComponent(issue)}`}>
      {issue}
    </Link>
  );
}
