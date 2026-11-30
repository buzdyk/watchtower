import type { PickFacts } from "../../pages/Suggestions.tsx";

// One note above the messages for all the lists, when the last load of the facts failed. Only a watch with a suggestion
// loads them. With old facts, the rows may be out of date. Without facts, they show the key and the summary only.
// A load that succeeds removes the note.
export function FactsNote({ chat }: { chat: { facts: PickFacts | null; factsFailed: boolean } }) {
  if (!chat.factsFailed) return null;
  return chat.facts ? (
    <p className="state" role="status">
      Could not load the issues. The suggestions may be out of date.
    </p>
  ) : (
    <p className="state state-error" role="alert">
      Could not load the issues. The suggestions show the key and the summary only.
    </p>
  );
}
