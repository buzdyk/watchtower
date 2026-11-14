// The count of the open items of a nav link. A zero count shows nothing. The accent bubble is for the inbox: its
// items need the user. The plain number is for the watches and the chats: it is information, not an alert.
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
