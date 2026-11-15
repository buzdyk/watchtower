import { NotebookPen } from "lucide-react";
import type { ChatListItem } from "@watchtower/contract";

// The filed extractions of the chat and all but the dropped ones, as "filed/total". A chat with no extraction has no text.
export function ExtractionCount({ extractions: { filed, total } }: { extractions: ChatListItem["extractions"] }) {
  if (total === 0) return null;
  const label = `${filed} of ${total} extractions filed`;
  return (
    <span className="extraction-count" role="img" aria-label={label} title={label}>
      <NotebookPen className="icon" size={14} aria-hidden="true" focusable="false" />
      {filed}/{total}
    </span>
  );
}
