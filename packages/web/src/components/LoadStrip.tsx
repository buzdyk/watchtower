// The placeholder of a first load: a strip that holds its space from the first render. The rules of .load-strip show
// it after 500 ms with a slow fade, so a fast load shows no strip, and a load of about 500 ms gives no flash. A screen
// reader reads the hidden text from the first render.
export function LoadStrip() {
  return (
    <div className="load-strip" role="status">
      <span className="visually-hidden">Loading…</span>
    </div>
  );
}
