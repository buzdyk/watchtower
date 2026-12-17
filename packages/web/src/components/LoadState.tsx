import type { Live } from "../useLive.ts";
import { LoadStrip } from "./LoadStrip.tsx";

// The load state of a live read: the strip of a first load, or the error of the last load.
export function LoadState({ state: { data, error, loading } }: { state: Pick<Live<unknown>, "data" | "error" | "loading"> }) {
  if (loading) return <LoadStrip />;
  if (!error) return null;
  return (
    <p className="state state-error" role="alert">
      {data !== undefined ? "Could not refresh. Showing the last data." : `Could not load: ${error.message}`}
    </p>
  );
}
