import { CirclePlay, GitPullRequest, MessageSquare, ScrollText, TowerControl } from "lucide-react";
import type { Team } from "@watchtower/contract";
import { Link } from "react-router";
import { prText } from "./PrLink.tsx";
import { useIssuePath } from "../issueTitles.tsx";

// size: the size of the icon in px. 14 next to --text-xs (a .card-meta), 16 in the other rows, as CopyButton.
type IconSize = 14 | 16;

// The issue page of the key, in the same tab. The icon has no text, so the name of the link is also the tooltip. team:
// the team of the row of the issue, when the card has the row.
export function IssueIconLink({ issue, size = 16, team }: { issue: string; size?: IconSize; team?: Team }) {
  const label = `Issue ${issue}`;
  return (
    <Link className="icon-link" to={useIssuePath(issue, team)} aria-label={label} title={label}>
      <ScrollText className="icon" size={size} aria-hidden="true" focusable="false" />
    </Link>
  );
}

// The pull request in a new tab. The link has the same name as PrLink gives the pull request. The icon has no text, so
// the name is also the tooltip.
export function PrIconLink({ url, size = 16 }: { url: string; size?: IconSize }) {
  const label = `Pull request ${prText(url)}`;
  return (
    <a className="icon-link" href={url} target="_blank" rel="noreferrer" aria-label={label} title={label}>
      <GitPullRequest className="icon" size={size} aria-hidden="true" focusable="false" />
    </a>
  );
}

const WATCH_ICONS = { watch: TowerControl, chat: MessageSquare, started: CirclePlay };

// A watch page, or a run page, in the same tab. The icon has no text, so the label is the name of the link and its
// tooltip.
export function WatchIconLink({
  to,
  label,
  kind = "watch",
  size = 16,
}: {
  to: string;
  label: string;
  kind?: keyof typeof WATCH_ICONS;
  size?: IconSize;
}) {
  const Icon = WATCH_ICONS[kind];
  return (
    <Link className="icon-link" to={to} aria-label={label} title={label}>
      <Icon className="icon" size={size} aria-hidden="true" focusable="false" />
    </Link>
  );
}
