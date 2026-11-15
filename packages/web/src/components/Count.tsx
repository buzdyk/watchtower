// The count of the open items of a label. A zero count shows nothing. The bubble is an alert: its items need the
// user. The plain number is information. The word after the number is for a screen reader: "open" when not given.
export function Count({ value, variant = "bubble", word = "open" }: { value: number; variant?: "bubble" | "plain"; word?: string }) {
  if (value === 0) return null;
  return (
    <>
      {" "}
      <span className={variant === "plain" ? "count-plain" : "count"}>
        {value}
        <span className="visually-hidden"> {word}</span>
      </span>
    </>
  );
}
