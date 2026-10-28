import { CircleDot, GitPullRequest } from "lucide-react";
import { Link } from "react-router";
import { prText } from "./PrLink.tsx";

// The issue page of the key, in the same tab. The icon is decoration, so the link names the key.
export function IssueIconLink({ issue }: { issue: string }) {
  return (
    <Link className="icon-link" to={`/issues/${encodeURIComponent(issue)}`} aria-label={`Issue ${issue}`}>
      <CircleDot className="icon" size={16} aria-hidden="true" focusable="false" />
    </Link>
  );
}

// The pull request in a new tab. The link has the same name as PrLink gives the pull request.
export function PrIconLink({ url }: { url: string }) {
  return (
    <a className="icon-link" href={url} target="_blank" rel="noreferrer" aria-label={`Pull request ${prText(url)}`}>
      <GitPullRequest className="icon" size={16} aria-hidden="true" focusable="false" />
    </a>
  );
}
