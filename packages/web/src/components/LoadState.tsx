import type { Live } from "../useLive.ts";

// The load state of a live read: Loading…, or the error of the last load.
export function LoadState({ state: { data, error, loading } }: { state: Pick<Live<unknown>, "data" | "error" | "loading"> }) {
  if (loading) return <p className="state" role="status">Loading…</p>;
  if (!error) return null;
  return (
    <p className="state state-error" role="alert">
      {data !== undefined ? "Could not refresh. Showing the last data." : `Could not load: ${error.message}`}
    </p>
  );
}
