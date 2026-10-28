import type { ReactNode } from "react";
import type { Live } from "../useLive.ts";

type Props<T> = {
  title: string;
  // The page shows the state. It does not change it.
  state: Omit<Live<T[]>, "update">;
  empty: string;
  // Shown under the title in every state, for example a form.
  intro?: ReactNode;
  children: (items: T[]) => ReactNode;
};

// One page: a title, then the loading, error, empty or loaded state.
export function PageBody<T>({ title, state, empty, intro, children }: Props<T>) {
  const { data, error, loading } = state;
  return (
    <section className="page" aria-labelledby="page-title">
      {/* A page can move the focus to its title, for example when the focused card goes. */}
      <h1 id="page-title" tabIndex={-1}>
        {title}
      </h1>
      {intro}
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
