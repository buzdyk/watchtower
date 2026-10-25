// The count of the open items of an inbox page. A zero count shows nothing.
export function Count({ value }: { value: number }) {
  if (value === 0) return null;
  return (
    <>
      {" "}
      <span className="count">
        {value}
        <span className="visually-hidden"> open</span>
      </span>
    </>
  );
}
