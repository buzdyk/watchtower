import type { ReactNode } from "react";
import type { Polled } from "../usePolling.ts";

type Props<T> = {
  title: string;
  state: Polled<T[]>;
  empty: string;
  children: (items: T[]) => ReactNode;
};

// One page: a title, then the loading, error, empty or loaded state.
export function PageBody<T>({ title, state, empty, children }: Props<T>) {
  const { data, error, loading } = state;
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title">{title}</h1>
      {loading && <p className="state" role="status">Loading…</p>}
      {error && (
        <p className="state state-error" role="alert">
          {data ? "Could not refresh. Showing the last data." : `Could not load: ${error.message}`}
        </p>
      )}
      {data?.length === 0 && <p className="state">{empty}</p>}
      {data && data.length > 0 && children(data)}
    </section>
  );
}
