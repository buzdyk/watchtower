import { useEffect } from "react";
import { useClient } from "../../client.tsx";
import { LoadState } from "../../components/LoadState.tsx";
import { topicsOf } from "../../topics.ts";
import { liveKey, useLive } from "../../useLive.ts";
import { DraftPanel, loadDraft } from "../Draft.tsx";

// Mounted once the issue of the watch is known, so the first load already asks for its draft.
// onFailed gets true when the draft could not load and no earlier load gave a draft.
export function DraftTab({ issue, onFailed }: { issue: string; onFailed: (failed: boolean) => void }) {
  const client = useClient();
  const draft = useLive(() => loadDraft(client, issue), topicsOf("draft", "questions"), liveKey("draft", issue));
  const failed = draft.data === undefined && draft.error !== undefined;
  useEffect(() => onFailed(failed), [failed, onFailed]);
  return (
    <>
      <LoadState state={draft} />
      {draft.data !== undefined && (
        <DraftPanel view={draft.data} onChange={(d) => draft.update((view) => view && { ...view, draft: d })} />
      )}
    </>
  );
}
