// The mark next to a label whose data could not load.
export function FailedMark() {
  return (
    <>
      {" "}
      <span className="count count-error">
        <span aria-hidden="true">!</span>
        <span className="visually-hidden">could not load</span>
      </span>
    </>
  );
}
