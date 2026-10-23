import { Link } from "react-router";

export function NotFoundPage() {
  return (
    <section className="page">
      <h1>Page not found</h1>
      <p className="state">
        <Link to="/">Go to the inbox</Link>
      </p>
    </section>
  );
}
