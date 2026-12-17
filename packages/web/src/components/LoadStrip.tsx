// The placeholder of a first load: a strip that holds its space from the first render. The rules of .load-strip show
// it after 150 ms, so a fast load shows no strip. A screen reader reads the hidden text from the first render.
export function LoadStrip() {
  return (
    <div className="load-strip" role="status">
      <span className="visually-hidden">Loading…</span>
    </div>
  );
}
