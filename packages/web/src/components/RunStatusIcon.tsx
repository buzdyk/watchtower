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

// The icon is decoration: the text next to it names the status for a screen reader. It takes the color of its parent.
// 14 px, because it goes next to --text-xs.
export function RunStatusIcon({ status }: { status: RunStatus }) {
  const Icon = RUN_STATUS_ICONS[status];
  return <Icon className={`icon run-status-icon run-status-icon-${status}`} size={14} aria-hidden="true" focusable="false" />;
}
