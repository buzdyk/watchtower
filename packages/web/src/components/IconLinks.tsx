import { Link } from "react-router";
import { IssueIcon, PrIcon } from "./Icons.tsx";
import { prText } from "./PrLink.tsx";

// The issue page of the key, in the same tab. The icon has no text, so the link names the key.
export function IssueIconLink({ issue }: { issue: string }) {
  return (
    <Link className="icon-link" to={`/issues/${encodeURIComponent(issue)}`} aria-label={`Issue ${issue}`}>
      <IssueIcon />
    </Link>
  );
}

// The pull request in a new tab. The link names the PR as PrLink does.
export function PrIconLink({ url }: { url: string }) {
  return (
    <a className="icon-link" href={url} target="_blank" rel="noreferrer" aria-label={`Pull request ${prText(url)}`}>
      <PrIcon />
    </a>
  );
}
