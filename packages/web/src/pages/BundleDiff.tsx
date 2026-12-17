import { useId } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { diffFiles, type FileChange, versionPath } from "../bundles.ts";
import { useClient } from "../client.tsx";
import { PageState } from "../components/PageBody.tsx";
import { BundlesBack } from "../components/SettingsTabs.tsx";
import { useScrollBox } from "../components/scrollBox.ts";
import { liveKey, useLive } from "../useLive.ts";
import { useTeam } from "../team.tsx";

const number = (value: string | null) => (value !== null && /^[1-9]\d*$/.test(value) ? Number(value) : null);

export function BundleDiffRoute() {
  const { name = "" } = useParams();
  const [params] = useSearchParams();
  const from = number(params.get("from"));
  const to = number(params.get("to"));
  if (from === null || to === null) {
    return (
      <section className="page" aria-labelledby="page-title">
        <BundlesBack />
        <h1 id="page-title" tabIndex={-1}>
          Diff of {name}
        </h1>
        <p className="state state-error" role="alert">
          Give two version numbers, for example ?from=1&amp;to=2.
        </p>
      </section>
    );
  }
  return <BundleDiffPage key={`${name}/${from}/${to}`} name={name} from={from} to={to} />;
}

// The files that changed from one version to the other: added, removed, or changed with the line diff of the content
// and the change of the executable flag and of the newline at the end. A file with no change does not show. Two
// versions do not change, so the page loads once.
function BundleDiffPage({ name, from, to }: { name: string; from: number; to: number }) {
  const team = useTeam();
  const client = useClient();
  const state = useLive(async () => {
    const [a, b] = await Promise.all([client.bundles.version(name, from), client.bundles.version(name, to)]);
    return diffFiles(a.files, b.files);
  }, undefined, liveKey("bundleDiff", name, from, to));
  return (
    <section className="page" aria-labelledby="page-title">
      <BundlesBack />
      <h1 id="page-title" tabIndex={-1}>
        Diff of {name} v{from} and v{to}
      </h1>
      <p className="actions">
        <Link to={versionPath(team, name, from)}>v{from}</Link>
        <Link to={versionPath(team, name, to)}>v{to}</Link>
      </p>
      <PageState state={state} empty="No file changed.">
        {(changes) => (
          <ol className="stack" aria-label="Changed files">
            {changes.map((change) => (
              <li key={change.path}>
                <FileDiff change={change} />
              </li>
            ))}
          </ol>
        )}
      </PageState>
    </section>
  );
}

const yesNo = (value: boolean) => (value ? "yes" : "no");

function FileDiff({ change }: { change: FileChange }) {
  const id = useId();
  const { path, kind, before, after, lines, newline } = change;
  const box = useScrollBox<HTMLPreElement>(`Changes of ${path}`);
  const flag = before && after && before.executable !== after.executable;
  const executable = !flag && (after ?? before)!.executable;
  return (
    <article className="row" aria-labelledby={`${id}-path`}>
      <h2 id={`${id}-path`} className="section-title mono">
        {path}
      </h2>
      <p className="card-meta">
        <span className={`badge badge-${kind}`}>{kind}</span>
        {flag && (
          <span>
            executable: {yesNo(before.executable)} → {yesNo(after.executable)}
          </span>
        )}
        {executable && <span className="badge">executable</span>}
        {newline && (
          <span>
            newline at end: {yesNo(newline.before)} → {yesNo(newline.after)}
          </span>
        )}
      </p>
      {lines.length > 0 && (
        <pre className="spec diff" {...box}>
          {lines.map((line, i) =>
            line.kind === "add" ? (
              <ins key={i}>{`+ ${line.text}`}</ins>
            ) : line.kind === "del" ? (
              <del key={i}>{`- ${line.text}`}</del>
            ) : (
              <span key={i}>{`  ${line.text}`}</span>
            ),
          )}
        </pre>
      )}
    </article>
  );
}
