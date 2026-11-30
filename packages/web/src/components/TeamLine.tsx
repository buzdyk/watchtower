import { RepoOf } from "./RunnerRow.tsx";

// The team of a watch and the repo of its runner. A team with no runner report has no runner.
export function TeamLine({ team }: { team: string }) {
  return (
    <p className="card-meta">
      <span>Team {team}</span>
      <RepoOf team={team} />
    </p>
  );
}
