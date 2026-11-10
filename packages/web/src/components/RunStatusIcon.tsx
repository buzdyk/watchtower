import type { RunStatus } from "@watchtower/contract";
import {
  CircleCheck,
  CircleDashed,
  CirclePause,
  CirclePlay,
  CircleQuestionMark,
  CircleX,
  type LucideIcon,
} from "lucide-react";

// One icon for each run status, so the status does not show by color only (WCAG 1.4.1).
export const RUN_STATUS_ICONS: Record<RunStatus, LucideIcon> = {
  queued: CircleDashed,
  running: CirclePlay,
  waiting: CircleQuestionMark,
  interrupted: CirclePause,
  done: CircleCheck,
  failed: CircleX,
};

// Decoration, hidden from a screen reader: the caller gives the status in text. It takes the color of its parent. 14 px,
// the icon size next to --text-xs.
export function RunStatusIcon({ status }: { status: RunStatus }) {
  const Icon = RUN_STATUS_ICONS[status];
  return <Icon className={`icon run-status-icon run-status-icon-${status}`} size={14} aria-hidden="true" focusable="false" />;
}
