import { type FormEvent, Fragment, useEffect, useId, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router";
import { ApiRequestError, type Bundle, BundleName, type Team } from "@watchtower/contract";
import { bundlePath, diffPath, editPath, versionPath } from "../bundles.ts";
import { useTeams, useTeamsFailed } from "../runners.tsx";
import { useClient } from "../client.tsx";
import { PageState } from "../components/PageBody.tsx";
import { BundlesBack, SettingsTabs } from "../components/SettingsTabs.tsx";
import { Time } from "../components/Time.tsx";
import { topicsOf } from "../topics.ts";
import { useLive } from "../useLive.ts";
import { useTeam } from "../team.tsx";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

// The instruction bundles (ADR 0034): a card for each bundle with its current version and its teams, a table with the
// bundle of each team, and a form for a new bundle.
export function BundlesPage() {
  const client = useClient();
  const state = useLive(() => client.bundles.list(), topicsOf("bundles"));
  // The team moves to the bundle of the response, so the list shows it before the next load.
  const moved = (bundle: Bundle) =>
    state.update((list) =>
      list.map((b) => (b.name === bundle.name ? bundle : { ...b, teams: b.teams.filter((t) => !bundle.teams.includes(t)) })),
    );
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Settings
      </h1>
      <SettingsTabs current="bundles" />
      <PageState state={state} empty="No bundles yet.">
        {(list) => (
          <ol className="bundle-cards" aria-label="Bundles">
            {list.map((bundle) => (
              <li key={bundle.name}>
                <BundleCard bundle={bundle} />
              </li>
            ))}
          </ol>
        )}
      </PageState>
      {state.data && state.data.length > 0 && (
        <>
          <TeamBundles bundles={state.data} onMoved={moved} />
          <NewBundle bundles={state.data} />
        </>
      )}
    </section>
  );
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function BundleCard({ bundle }: { bundle: Bundle }) {
  const pageTeam = useTeam();
  const { name, current, files, skills, teams } = bundle;
  const id = useId();
  return (
    <article className="card bundle-card" aria-labelledby={`${id}-name`}>
      <h2 id={`${id}-name`} className="card-title">
        {name}
      </h2>
      <p className="card-meta">
        {current ? (
          <>
            <span>v{current.number}</span>
            <Time at={current.createdAt} />
            <span>{plural(files, "file")}</span>
          </>
        ) : (
          <span>No version yet</span>
        )}
        <span>{teams.length > 0 ? `Teams: ${teams.join(", ")}` : "No team"}</span>
      </p>
      {/* Each name of a skill is in a span that does not wrap, so a line breaks only between two names, not at a
          hyphen in a name. */}
      {current && (
        <p className="bundle-skills">
          {skills.length > 0 ? (
            <>
              Skills:{" "}
              {skills.map((skill, i) => (
                <Fragment key={skill}>
                  {i > 0 && ", "}
                  <span className="bundle-skill">{skill}</span>
                </Fragment>
              ))}
            </>
          ) : (
            "No skill"
          )}
        </p>
      )}
      {current?.note && <p className="bundle-note">{current.note}</p>}
      <p className="actions">
        <Link className="secondary" to={current ? versionPath(pageTeam, name, current.number) : bundlePath(pageTeam, name)}>
          View
        </Link>
        <Link className="primary" to={editPath(pageTeam, name)}>
          Edit
        </Link>
        {current && current.number > 1 && (
          <Link className="secondary" to={diffPath(pageTeam, name, current.number - 1, current.number)}>
            Diff
          </Link>
        )}
      </p>
    </article>
  );
}

// The bundle of each team. Set sends PUT /teams/:team/bundle. The teams are the teams of GET /runners (ADR 0033), then
// each other team that a bundle has, so that the page still shows a team whose runner has no report.
function TeamBundles({ bundles, onMoved }: { bundles: Bundle[]; onMoved: (bundle: Bundle) => void }) {
  const runners = useTeams();
  const failed = useTeamsFailed();
  const teams = [...runners, ...[...new Set(bundles.flatMap((b) => b.teams))].filter((t) => !runners.includes(t)).toSorted()];
  return (
    <section className="bundle-section" aria-labelledby="bundle-teams">
      <h2 id="bundle-teams" className="section-title">
        Teams
      </h2>
      {failed && (
        <p className="card-meta" role="status">
          Could not load the teams: the list has only WT and the teams of the bundles.
        </p>
      )}
      <table className="bundle-teams" aria-labelledby="bundle-teams">
        <thead>
          <tr>
            <th scope="col">Team</th>
            <th scope="col">Bundle</th>
          </tr>
        </thead>
        <tbody>
          {teams.map((team) => (
            <TeamRow key={team} team={team} bundles={bundles} onMoved={onMoved} />
          ))}
        </tbody>
      </table>
    </section>
  );
}

function TeamRow({ team, bundles, onMoved }: { team: Team; bundles: Bundle[]; onMoved: (bundle: Bundle) => void }) {
  const client = useClient();
  const id = useId();
  const current = bundles.find((b) => b.teams.includes(team))?.name ?? "";
  const [picked, setPicked] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const value = picked ?? current;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSending(true);
    setError(null);
    try {
      onMoved(await client.bundles.setTeam(team, { bundle: value }));
      setPicked(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };
  return (
    <tr>
      <th scope="row" id={`${id}-team`}>
        {team}
      </th>
      <td>
        <form className="bundle-team" aria-label={`Bundle of team ${team}`} onSubmit={submit}>
          <select aria-labelledby={`${id}-team`} value={value} onChange={(e) => setPicked(e.target.value)} disabled={sending}>
            {current === "" && (
              <option value="" disabled>
                No bundle
              </option>
            )}
            {/* A team on a bundle with no version has no instructions for its runs: GET /teams/:team/bundle gets 404. */}
            {bundles.map((b) => (
              <option key={b.name} value={b.name} disabled={!b.current && b.name !== current}>
                {b.current ? b.name : `${b.name} (no version)`}
              </option>
            ))}
          </select>
          <button type="submit" className="secondary" disabled={sending || value === "" || value === current}>
            {sending ? "Setting…" : "Set"}
          </button>
          {error && (
            <p className="state-error" role="alert">
              Could not set the bundle of {team}: {error}
            </p>
          )}
        </form>
      </td>
    </tr>
  );
}

// POST /bundles, then version 1 with the files of the current version of the source. A 409 on a bundle with no version
// is the bundle of a create whose write of version 1 failed: a new Create writes version 1 of it.
function NewBundle({ bundles }: { bundles: Bundle[] }) {
  const pageTeam = useTeam();
  const client = useClient();
  const navigate = useNavigate();
  const id = useId();
  const sources = bundles.filter((b) => b.current);
  const [name, setName] = useState("");
  const [source, setSource] = useState("");
  // The source of the files: the pick of the user while it has a version, else the first bundle with a version. The
  // list can get its first bundle with a version after the mount.
  const picked = sources.some((b) => b.name === source) ? source : (sources[0]?.name ?? "");
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  // Moves focus to the name when it has an error, so that a screen reader reads the error.
  useEffect(() => {
    if (nameError) nameRef.current?.focus();
  }, [nameError]);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const parsed = BundleName.safeParse(name.trim());
    if (!parsed.success) {
      setNameError("Give lower-case words with - between them, for example light.");
      return;
    }
    setNameError(null);
    const from = sources.find((b) => b.name === picked)?.current;
    // This check is only for safety: Create is disabled while no bundle has a version.
    if (!from) {
      setError("No bundle has a version to give the files.");
      return;
    }
    setSending(true);
    try {
      await client.bundles.create({ name: parsed.data });
    } catch (err) {
      const exists = err instanceof ApiRequestError && err.status === 409;
      const empty = exists && (await hasNoVersion(client, parsed.data));
      if (!empty) {
        if (exists) setNameError(`A bundle with the name ${parsed.data} exists.`);
        else setError(`Could not create the bundle: ${errorText(err)}`);
        setSending(false);
        return;
      }
    }
    try {
      const { files } = await client.bundles.version(picked, from.number);
      const version = await client.bundles.write(parsed.data, { base: null, note: `From ${picked} v${from.number}`, files });
      navigate(versionPath(pageTeam, parsed.data, version.number));
    } catch (err) {
      setError(`The bundle ${parsed.data} exists, but could not write its version 1: ${errorText(err)}. Create it again to write version 1.`);
      setSending(false);
    }
  };
  return (
    <section className="bundle-section" aria-labelledby="bundle-new">
      <h2 id="bundle-new" className="section-title">
        New bundle
      </h2>
      <form className="watch-fields" aria-labelledby="bundle-new" onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor={`${id}-name`}>Name</label>
          <input
            ref={nameRef}
            id={`${id}-name`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="light"
            autoComplete="off"
            spellCheck={false}
            disabled={sending}
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? `${id}-name-error` : undefined}
          />
          {nameError && (
            <span id={`${id}-name-error`} className="field-error">
              {nameError}
            </span>
          )}
        </div>
        <div className="field">
          <label htmlFor={`${id}-source`}>Files from</label>
          <select id={`${id}-source`} value={picked} onChange={(e) => setSource(e.target.value)} disabled={sending}>
            {sources.map((b) => (
              <option key={b.name} value={b.name}>
                {b.name} v{b.current!.number}
              </option>
            ))}
          </select>
        </div>
        {error && (
          <p className="state-error" role="alert">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="submit" className="primary" disabled={sending || sources.length === 0}>
            {sending ? "Creating…" : "Create bundle"}
          </button>
        </div>
      </form>
    </section>
  );
}

// True when the bundle has no version. False when it has one, or when the read fails.
async function hasNoVersion(client: ReturnType<typeof useClient>, name: string): Promise<boolean> {
  try {
    return (await client.bundles.versions(name)).length === 0;
  } catch {
    return false;
  }
}

// /settings/bundles/:name goes to the current version. A bundle with no version shows that, with a link to the editor.
export function BundleRedirect() {
  const { name = "" } = useParams();
  return <BundleCurrent key={name} name={name} />;
}

function BundleCurrent({ name }: { name: string }) {
  const pageTeam = useTeam();
  const client = useClient();
  const state = useLive(() => client.bundles.versions(name), topicsOf("bundleVersions"));
  const newest = state.data?.[0];
  if (newest) return <Navigate to={versionPath(pageTeam, name, newest.number)} replace />;
  return (
    <section className="page" aria-labelledby="page-title">
      <BundlesBack />
      <h1 id="page-title" tabIndex={-1}>
        {name}
      </h1>
      <PageState state={state} empty="No version yet.">
        {() => null}
      </PageState>
      {state.data && (
        <p className="state">
          <Link to={editPath(pageTeam, name)}>Write version 1</Link>
        </p>
      )}
    </section>
  );
}
