import type { ReactNode } from "react";
import type { Live } from "../useLive.ts";
import { LoadStrip } from "./LoadStrip.tsx";

type StateProps<T> = {
  // The page shows the state. It does not change it.
  state: Omit<Live<T[]>, "update">;
  // Null shows no line for an empty list, for example when the page shows a card in its place.
  empty: string | null;
  children: (items: T[]) => ReactNode;
};

type Props<T> = StateProps<T> & {
  title: string;
  // Shown under the title in every state, for example a form.
  intro?: ReactNode;
};

// One page: a title, then the loading, error, empty or loaded state.
export function PageBody<T>({ title, state, empty, intro, children }: Props<T>) {
  return (
    <section className="page" aria-labelledby="page-title">
      {/* A page can move the focus to its title, for example when the focused card goes. */}
      <h1 id="page-title" tabIndex={-1}>
        {title}
      </h1>
      {intro}
      <PageState state={state} empty={empty}>
        {children}
      </PageState>
    </section>
  );
}

// The loading, error, empty or loaded state of a list, for example in a tab of a page.
export function PageState<T>({ state, empty, children }: StateProps<T>) {
  const { data, error, loading } = state;
  return (
    <>
      {loading && <LoadStrip />}
      {error && (
        <p className="state state-error" role="alert">
          {data ? "Could not refresh. Showing the last data." : `Could not load: ${error.message}`}
        </p>
      )}
      {data?.length === 0 && empty !== null && <p className="state">{empty}</p>}
      {data && data.length > 0 && children(data)}
    </>
  );
}
