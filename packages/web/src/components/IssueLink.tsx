import { Link } from "react-router";

export function issueUrl(issue: string): string {
  return `https://linear.app/vibegarage/issue/${issue}`;
}

export function IssueLink({ issue }: { issue: string }) {
  return (
    <Link className="issue" to={`/issues/${encodeURIComponent(issue)}`}>
      {issue}
    </Link>
  );
}
