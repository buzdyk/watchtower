import { CircleDot, CirclePlay, GitPullRequest, MessageSquare, TowerControl } from "lucide-react";
import { Link } from "react-router";
import { prText } from "./PrLink.tsx";

// The issue page of the key, in the same tab. The icon has no text, so the name of the link is also the tooltip.
export function IssueIconLink({ issue }: { issue: string }) {
  const label = `Issue ${issue}`;
  return (
    <Link className="icon-link" to={`/issues/${encodeURIComponent(issue)}`} aria-label={label} title={label}>
      <CircleDot className="icon" size={16} aria-hidden="true" focusable="false" />
    </Link>
  );
}

// The pull request in a new tab. The link has the same name as PrLink gives the pull request. The icon has no text, so
// the name is also the tooltip.
export function PrIconLink({ url }: { url: string }) {
  const label = `Pull request ${prText(url)}`;
  return (
    <a className="icon-link" href={url} target="_blank" rel="noreferrer" aria-label={label} title={label}>
      <GitPullRequest className="icon" size={16} aria-hidden="true" focusable="false" />
    </a>
  );
}

const WATCH_ICONS = { watch: TowerControl, chat: MessageSquare, started: CirclePlay };

// A watch page, or a run page, in the same tab: a tower for a watch, a speech bubble for a chat, a play button for the
// watch that an extraction started. The icon has no text, so the label is the name of the link and its tooltip.
export function WatchIconLink({
  to,
  label,
  kind = "watch",
}: {
  to: string;
  label: string;
  kind?: keyof typeof WATCH_ICONS;
}) {
  const Icon = WATCH_ICONS[kind];
  return (
    <Link className="icon-link" to={to} aria-label={label} title={label}>
      <Icon className="icon" size={16} aria-hidden="true" focusable="false" />
    </Link>
  );
}
