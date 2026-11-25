import { type FormEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ApiRequestError, type TeamToken, type TeamTokenCreated } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { errorText } from "../errorText.ts";
import { CopyButton } from "../components/CopyButton.tsx";
import { PageState } from "../components/PageBody.tsx";
import { SettingsTabs } from "../components/SettingsTabs.tsx";
import { Time } from "../components/Time.tsx";
import { topicsOf } from "../topics.ts";
import { useLive } from "../useLive.ts";

export const REVOKE_CONFIRM = "The runner with this token stops at its next call.";

// The team tokens (docs/team-tokens.md): a form that makes a token, the new token once, and the list with Revoke. Only
// the answer of the make has the token. The page keeps it in its state only, so a reload or another page drops it.
export function TeamTokensPage() {
  const client = useClient();
  const state = useLive(() => client.teamTokens.list(), topicsOf("teamTokens"));
  const [made, setMade] = useState<TeamTokenCreated | null>(null);
  // The row goes into the list before the next load, with no token.
  const put = ({ token: _, ...row }: TeamToken & { token?: string }) =>
    state.update((list) => [row, ...list.filter((t) => t.id !== row.id)].toSorted((a, b) => b.createdAt.localeCompare(a.createdAt)));
  // A revoked token is of no use: after a revoke here or in another tab, the box does not offer it.
  const shown = made && !state.data?.some((t) => t.id === made.id && t.revokedAt) ? made : null;
  // True while the focus is in the box. When the list hides the box, the focus goes with it to no element: then the
  // heading of the form gets it.
  const boxFocus = useRef(false);
  useLayoutEffect(() => {
    if (shown || !boxFocus.current) return;
    boxFocus.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body) document.getElementById("token-new")?.focus();
  }, [shown]);
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Settings
      </h1>
      <SettingsTabs current="tokens" />
      <NewToken
        onMade={(created) => {
          setMade(created);
          put(created);
        }}
      />
      {shown && (
        <MadeToken
          token={shown}
          onFocusIn={(inside) => (boxFocus.current = inside)}
          onClose={() => {
            setMade(null);
            // The Close button goes away with the box. The heading of the form gets the focus.
            document.getElementById("token-new")?.focus();
          }}
        />
      )}
      <section className="bundle-section" aria-labelledby="token-list">
        <h2 id="token-list" className="section-title">
          Tokens
        </h2>
        <PageState state={state} empty="No tokens yet.">
          {(list) => <TokenTable tokens={list} onRevoked={put} />}
        </PageState>
      </section>
    </section>
  );
}

// A 4xx: the api made no token. A timeout, a body that does not parse, no answer or a 5xx can come after the make.
const refused = (err: unknown) => err instanceof ApiRequestError && err.status < 500;
// A full stop after the error, if it has no sentence end, so that the hint starts a new sentence.
const sentenceEnd = (text: string) => (/[.!?]$/.test(text) ? "" : ".");
// The list loads the row of such a token on the change of team_tokens, but nobody saw the token.
export const unseenHint = ({ team, repo }: { team: string; repo: string }) =>
  `The api can still have made the token. If the list has a new token of ${team} for ${repo}, revoke it, then make the token again.`;

// POST /team-tokens. The api checks the team and the repo: its 400 shows under the form.
function NewToken({ onMade }: { onMade: (created: TeamTokenCreated) => void }) {
  const client = useClient();
  const id = useId();
  const [team, setTeam] = useState("");
  const [repo, setRepo] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const teamInput = useRef<HTMLInputElement>(null);
  const repoInput = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSending(true);
    setError(null);
    const input = { team: team.trim(), repo: repo.trim() };
    try {
      onMade(await client.teamTokens.create(input));
      setTeam("");
      setRepo("");
    } catch (err) {
      // The disabled button lost the focus. The focus moves only from the button or from no element.
      const active = document.activeElement;
      const focused = active === null || active === document.body || active === button.current;
      flushSync(() => {
        setError(`Could not make the token: ${errorText(err)}${refused(err) ? "" : `${sentenceEnd(errorText(err))} ${unseenHint(input)}`}`);
        setSending(false);
      });
      // The field that the 400 names first gets the focus, else the Repo field.
      const named = err instanceof ApiRequestError ? err.body?.issues?.[0]?.path : undefined;
      if (focused) (named === "team" ? teamInput : repoInput).current?.focus();
    } finally {
      setSending(false);
    }
  };
  return (
    <section className="bundle-section" aria-labelledby="token-new">
      <h2 id="token-new" className="section-title" tabIndex={-1}>
        New token
      </h2>
      <form className="watch-fields" aria-labelledby="token-new" onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor={`${id}-team`}>Team key</label>
          <input
            id={`${id}-team`}
            ref={teamInput}
            className="mono"
            value={team}
            onChange={(e) => setTeam(e.target.value)}
            placeholder="NS"
            autoComplete="off"
            spellCheck={false}
            disabled={sending}
          />
        </div>
        <div className="field">
          <label htmlFor={`${id}-repo`}>Repo</label>
          <input
            id={`${id}-repo`}
            ref={repoInput}
            className="mono"
            value={repo}
            onChange={(e) => setRepo(e.target.value)}
            placeholder="owner/name"
            autoComplete="off"
            spellCheck={false}
            disabled={sending}
          />
        </div>
        {error && (
          <p className="state-error" role="alert">
            {error}
          </p>
        )}
        <div className="actions">
          <button ref={button} type="submit" className="primary" disabled={sending || team.trim() === "" || repo.trim() === ""}>
            {sending ? "Making…" : "Make token"}
          </button>
        </div>
      </form>
    </section>
  );
}

// The token of the last make, with a Copy button. It stays until the user closes it, leaves the page, or the list shows it revoked.
function MadeToken({ token, onClose, onFocusIn }: { token: TeamTokenCreated; onClose: () => void; onFocusIn: (inside: boolean) => void }) {
  // The heading of the box gets the focus after each make, so a screen reader reads the new token next.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), [token.id]);
  return (
    <section
      className="token-made"
      aria-labelledby="token-made"
      onFocus={() => onFocusIn(true)}
      // A browser can blur the focused element with no target when the box goes away: only a move to an element
      // outside the box clears the flag.
      onBlur={(e) => {
        if (e.relatedTarget !== null && !e.currentTarget.contains(e.relatedTarget)) onFocusIn(false);
      }}
    >
      <h2 id="token-made" className="section-title" tabIndex={-1} ref={heading}>
        Token of {token.team} for {token.repo}
      </h2>
      <p className="token-value">
        <code>{token.token}</code>
        <CopyButton text={token.token} label="Copy token" />
      </p>
      <p className="card-meta">Copy it now. Watch Tower does not show it again.</p>
      <p className="actions">
        <button type="button" className="secondary" onClick={onClose}>
          Close
        </button>
      </p>
    </section>
  );
}

function TokenTable({ tokens, onRevoked }: { tokens: TeamToken[]; onRevoked: (token: TeamToken) => void }) {
  return (
    <div className="token-table">
      <table className="bundle-teams" aria-labelledby="token-list">
        <thead>
          <tr>
            <th scope="col">Team</th>
            <th scope="col">Repo</th>
            <th scope="col">Made</th>
            <th scope="col">Revoked</th>
          </tr>
        </thead>
        <tbody>
          {tokens.map((token) => (
            <TokenRow key={token.id} token={token} onRevoked={onRevoked} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

// A repo is owner/name. The <wbr> lets a narrow cell break the line after the "/", which is no break opportunity.
function RepoName({ repo }: { repo: string }) {
  const slash = repo.indexOf("/");
  if (slash < 0) return repo;
  return (
    <>
      {repo.slice(0, slash + 1)}
      <wbr />
      {repo.slice(slash + 1)}
    </>
  );
}

function TokenRow({ token, onRevoked }: { token: TeamToken; onRevoked: (token: TeamToken) => void }) {
  const client = useClient();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const rowHeader = useRef<HTMLTableCellElement>(null);
  // The focus moves only from the button or from no element, not from an element of the user. After the user leaves
  // the page, the ref of the row header is null, so no focus moves on the next page.
  // A load of the list can land before the answer and take the button away: then the focus is on no element.
  const hasFocus = () => {
    const active = document.activeElement;
    return active === null || active === document.body || active === button.current;
  };
  const revoke = async () => {
    if (!window.confirm(REVOKE_CONFIRM)) return;
    setSending(true);
    setError(null);
    try {
      const revoked = await client.teamTokens.revoke(token.id);
      const focused = hasFocus();
      // The Revoke button goes away. The team of the row gets the focus.
      flushSync(() => {
        onRevoked(revoked);
        setSending(false);
      });
      if (focused) rowHeader.current?.focus();
    } catch (err) {
      const focused = hasFocus();
      flushSync(() => {
        setError(`Could not revoke the token: ${errorText(err)}`);
        setSending(false);
      });
      // The disabled button lost the focus. The focus goes back to it.
      if (focused) button.current?.focus();
    }
  };
  return (
    <tr>
      <th scope="row" tabIndex={-1} ref={rowHeader}>
        {token.team}
      </th>
      <td className="mono">
        <RepoName repo={token.repo} />
      </td>
      <td>
        <Time at={token.createdAt} />
      </td>
      <td>
        {token.revokedAt ? (
          <Time at={token.revokedAt} />
        ) : (
          <>
            <button ref={button} type="button" className="secondary token-revoke" onClick={revoke} disabled={sending} aria-label={`${sending ? "Revoking" : "Revoke"} the token of ${token.team} for ${token.repo}`}>
              {sending ? "Revoking…" : "Revoke"}
            </button>
            {error && (
              <p className="state-error" role="alert">
                {error}
              </p>
            )}
          </>
        )}
      </td>
    </tr>
  );
}
