import type { Question } from "@watchtower/contract";
import { useAdded } from "../Announce.tsx";
import { entryKey, firstLine, type Entry } from "./entries.ts";

// An item of ChatNews: an entry, or the text in place of the answer form of an open question that does not wait.
type News = Entry | { kind: "no-wait"; question: Question; text: string };

// What a screen reader reads when a load brings new entries from the agent: a message, or an open question.
// With noWait, it also reads the text in place of the answer form when a load makes an open question that waits
// into one that does not wait: the text mounts with the row, and a status that mounts with its text is often not read.
// The first load reads nothing. A load that changes nothing leaves the status as it is. A load that changes
// the list and brings nothing new clears the status, for example when the user answers a question: the old
// text names a question that is not open now.
export function ChatNews({ entries, noWait }: { entries: Entry[] | undefined; noWait?: (q: Question) => string }) {
  const news = entries?.flatMap((e): News[] => {
    if (e.kind === "message") return e.message.author === "agent" ? [e] : [];
    if (e.kind !== "question" || e.question.status !== "open") return [];
    return noWait && !e.question.waits ? [e, { kind: "no-wait", question: e.question, text: noWait(e.question) }] : [e];
  });
  const { items, seq } = useAdded(news, newsKey);
  return (
    <div className="visually-hidden" role="status" aria-label="New messages">
      {items.length > 0 && (
        <span key={seq}>
          {/* Oldest first, as the agent wrote them. */}
          {items.toReversed().map((e) => (
            <span key={newsKey(e)}>{`${newsLine(e)} `}</span>
          ))}
        </span>
      )}
    </div>
  );
}

function newsKey(e: News): string {
  return e.kind === "no-wait" ? `no-wait-${e.question.id}` : entryKey(e);
}

function newsLine(e: News): string {
  if (e.kind === "message") return `${e.message.subagent?.label ?? "Agent"}: ${firstLine(e.message.text)}`;
  if (e.kind === "no-wait") return `${e.text} Question: ${e.question.question}`;
  return e.kind === "question" ? `Question: ${e.question.question}` : "";
}
