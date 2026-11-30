import { type FormEvent, useId, useState } from "react";
import { useNavigate } from "react-router";
import { ApiRequestError } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { errorText } from "../errorText.ts";
import { MAIN_TEAM, teamsOf, useRunners } from "../runners.tsx";
import { readLastTeam, teamPath } from "../team.tsx";

// The make and the delete of a team, on the settings page of a team (ADR 0033).

// POST /teams: the person types the key of a new team. After the make, the row goes into the teams before the next
// load, and the page goes to the settings of the new team: its settings, its token and its bundle come next. A 4xx
// shows the message of the api, for example a 409 for a key with a row. A timeout or a 5xx can come after the make.
export function NewTeam() {
  const client = useClient();
  const { teams } = useRunners();
  const navigate = useNavigate();
  const id = useId();
  const [key, setKey] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const make = async (event: FormEvent) => {
    event.preventDefault();
    const team = key.trim();
    if (!team) return;
    setSending(true);
    setError(null);
    try {
      const row = await client.teams.create({ team });
      teams.update((list) => [...list.filter((t) => t.team !== row.team), row].toSorted((a, b) => a.team.localeCompare(b.team)));
      void navigate(teamPath(row.team, "/settings"));
    } catch (err) {
      if (err instanceof ApiRequestError && err.status < 500) setError(`Could not make team ${team}: ${errorText(err)}.`);
      else setError(`The page does not know if the API made team ${team}. Reload the page and check the teams.`);
      setSending(false);
    }
  };

  return (
    <section className="bundle-section" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="section-title">
        New team
      </h2>
      <form className="watch-fields" aria-label="New team" onSubmit={make} noValidate>
        <p id={`${id}-hint`}>Make the team first, then its settings, its token and its bundle. The key is capital letters and digits, for example NS.</p>
        <div className="field">
          <label htmlFor={`${id}-key`}>Team key</label>
          <input
            id={`${id}-key`}
            className="mono field-narrow"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            disabled={sending}
            aria-describedby={`${id}-hint`}
            placeholder="NS"
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <div className="actions">
          <button type="submit" className="primary" disabled={sending || key.trim() === ""}>
            {sending ? "Making…" : "Make team"}
          </button>
        </div>
        {error && (
          <p className="state-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </section>
  );
}

export const deleteConfirmText = (team: string) =>
  `Delete team ${team}? Its tokens are revoked, and its issue rows, settings and runner reports are removed. Done watches and runs stay.`;

// The delete of a team that is not WT: the person types the team key, and the page sends DELETE /teams/:team. After the
// delete, the page loads the teams of GET /teams again and goes to the Dashboard of the last team, or of WT when the
// last team is the deleted team.
export function DeleteTeam({ team }: { team: string }) {
  const client = useClient();
  const { teams: rows } = useRunners();
  const navigate = useNavigate();
  const id = useId();
  const [typed, setTyped] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const remove = async (event: FormEvent) => {
    event.preventDefault();
    if (typed !== team) return;
    setSending(true);
    setError(null);
    try {
      await client.teams.delete(team);
    } catch (err) {
      // A 4xx tells why the api did not delete the team, for example a 409 for live work. A timeout, a 5xx or a body
      // that does not parse leaves the page with no knowledge of the delete.
      if (err instanceof ApiRequestError && err.status < 500) setError(`Could not delete team ${team}: ${err.message}.`);
      else setError(`The page does not know if the API deleted team ${team}. Reload the page and check the teams.`);
      setSending(false);
      return;
    }
    // The team is gone, so a failed load of the teams does not stop the move: the stream loads them again.
    let teams: string[] | null = null;
    try {
      const list = await client.teams.list();
      rows.update(() => list);
      teams = teamsOf(list);
    } catch {
      // The teams stay as they were.
    }
    const last = readLastTeam();
    const to = last && last !== team && (teams === null || teams.includes(last)) ? last : MAIN_TEAM;
    void navigate(teamPath(to, "/dashboard"));
  };

  return (
    <section className="bundle-section settings-delete" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="section-title">
        Delete team
      </h2>
      <form className="watch-fields" aria-label={`Delete team ${team}`} onSubmit={remove} noValidate>
        <p id={`${id}-confirm`}>{deleteConfirmText(team)}</p>
        <div className="field">
          <label htmlFor={`${id}-key`}>Type {team} to confirm</label>
          <input
            id={`${id}-key`}
            className="mono field-narrow"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            disabled={sending}
            aria-describedby={`${id}-confirm`}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <div className="actions">
          <button type="submit" className="danger" disabled={sending || typed !== team}>
            {sending ? "Deleting…" : `Delete team ${team}`}
          </button>
        </div>
        {error && (
          <p className="state-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </section>
  );
}
