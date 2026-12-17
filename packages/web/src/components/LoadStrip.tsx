// The placeholder of a first load: a strip that shows from the first render. A screen reader reads the hidden text.
export function LoadStrip() {
  return (
    <div className="load-strip" role="status">
      <span className="visually-hidden">Loading…</span>
    </div>
  );
}
