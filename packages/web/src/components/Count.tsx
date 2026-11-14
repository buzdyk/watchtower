// The count of the open items of a nav link. A zero count shows nothing. The bubble is an alert: its items need the
// user. The plain number is information.
export function Count({ value, variant = "bubble" }: { value: number; variant?: "bubble" | "plain" }) {
  if (value === 0) return null;
  return (
    <>
      {" "}
      <span className={variant === "plain" ? "count-plain" : "count"}>
        {value}
        <span className="visually-hidden"> open</span>
      </span>
    </>
  );
}
