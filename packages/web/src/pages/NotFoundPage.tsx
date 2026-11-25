import { Link } from "react-router";
import { teamPath, useTeam } from "../team.tsx";

export function NotFoundPage() {
  const team = useTeam();
  return (
    <section className="page">
      <h1>Page not found</h1>
      <p className="state">
        <Link to={teamPath(team, "/dashboard")}>Go to Dashboard</Link>
      </p>
    </section>
  );
}
