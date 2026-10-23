export function issueUrl(issue: string): string {
  return `https://linear.app/vibegarage/issue/${issue}`;
}

export function IssueLink({ issue }: { issue: string }) {
  return (
    <a className="issue" href={issueUrl(issue)} target="_blank" rel="noreferrer">
      {issue}
    </a>
  );
}
