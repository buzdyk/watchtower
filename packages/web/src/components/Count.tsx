// The count of the open items of a label. A zero count shows nothing. The bubble is an alert: its items need the
// user. The plain number is information. A plain accent number is a plain number apart from the plain number next to
// it, for example the questions of the user next to the questions of the overseer. The word after the number is for a
// screen reader: "open" when not given.
const CLASSES = { bubble: "count", plain: "count-plain", "plain-accent": "count-plain count-accent" };

export function Count({
  value,
  variant = "bubble",
  word = "open",
}: {
  value: number;
  variant?: keyof typeof CLASSES;
  word?: string;
}) {
  if (value === 0) return null;
  return (
    <>
      {" "}
      <span className={CLASSES[variant]}>
        {value}
        <span className="visually-hidden"> {word}</span>
      </span>
    </>
  );
}
