import { Link, useParams, useSearchParams } from "react-router";
import type { BundleFile, BundleVersionSummary } from "@watchtower/contract";
import { diffPath, editPath, versionPath } from "../bundles.ts";
import { useClient } from "../client.tsx";
import { PageState } from "../components/PageBody.tsx";
import { BundlesBack } from "../components/SettingsTabs.tsx";
import { useScrollBox } from "../components/scrollBox.ts";
import { Time } from "../components/Time.tsx";
import { topicsOf } from "../topics.ts";
import { liveKey, useLive } from "../useLive.ts";
import { useTeam } from "../team.tsx";

export function BundleVersionRoute() {
  const { name = "", number = "" } = useParams();
  return <BundleVersionPage key={`${name}/${number}`} name={name} number={Number(number)} />;
}

// One version of a bundle: its paths, the raw text of the file of ?file=, and the list of the versions. A version
// does not change, so it loads once. The list of the versions loads again on a new version.
function BundleVersionPage({ name, number }: { name: string; number: number }) {
  const team = useTeam();
  const client = useClient();
  const version = useLive(() => client.bundles.version(name, number).then((v) => [v]), undefined, liveKey("bundleVersion", name, number));
  const versions = useLive(() => client.bundles.versions(name), topicsOf("bundleVersions"), liveKey("bundleVersions", name));
  const current = versions.data?.[0]?.number;
  const edit = editPath(team, name);
  return (
    <section className="page" aria-labelledby="page-title">
      <BundlesBack />
      <h1 id="page-title" tabIndex={-1}>
        {name} v{Number.isSafeInteger(number) ? number : "?"}
      </h1>
      <PageState state={version} empty="">
        {([v]) => (
          <>
            <p className="card-meta">
              {current === v!.number && <span className="badge">current</span>}
              <Time at={v!.createdAt} />
              {v!.note && <span>{v!.note}</span>}
            </p>
            <p className="actions">
              <Link className="primary" to={edit}>
                Edit
              </Link>
              {v!.number > 1 && (
                <Link className="secondary" to={diffPath(team, name, v!.number - 1, v!.number)}>
                  Diff from v{v!.number - 1}
                </Link>
              )}
              {current !== undefined && current !== v!.number && (
                <Link className="secondary" to={`${edit}?restore=${v!.number}`}>
                  Restore
                </Link>
              )}
            </p>
            <Files files={v!.files} />
          </>
        )}
      </PageState>
      <section className="bundle-section" aria-labelledby="bundle-versions">
        <h2 id="bundle-versions" className="section-title">
          Versions
        </h2>
        <PageState state={versions} empty="No version yet.">
          {(list) => <Versions name={name} versions={list} number={number} />}
        </PageState>
      </section>
    </section>
  );
}

// The paths of the version. A click on a path shows the raw text of its file under the list.
function Files({ files }: { files: BundleFile[] }) {
  const [params] = useSearchParams();
  const path = params.get("file");
  const open = files.find((f) => f.path === path);
  return (
    <section className="bundle-section" aria-labelledby="bundle-files">
      <h2 id="bundle-files" className="section-title">
        Files
      </h2>
      <ul className="stack" aria-label="Files">
        {files.map((f) => (
          <li key={f.path} className="row bundle-file-row">
            <Link to={`?file=${encodeURIComponent(f.path)}`} aria-current={f === open ? "true" : undefined} className="mono">
              {f.path}
            </Link>
            {f.executable && <span className="badge">executable</span>}
          </li>
        ))}
      </ul>
      {open && <FileText file={open} />}
    </section>
  );
}

function FileText({ file }: { file: BundleFile }) {
  const box = useScrollBox<HTMLPreElement>(file.path);
  return (
    <section className="bundle-file" aria-labelledby="bundle-file-path">
      <h3 id="bundle-file-path" className="mono">
        {file.path}
        {file.executable && <span className="badge">executable</span>}
      </h3>
      <pre className="spec bundle-text" {...box}>
        {file.content}
      </pre>
    </section>
  );
}

function Versions({ name, versions, number }: { name: string; versions: BundleVersionSummary[]; number: number }) {
  const team = useTeam();
  return (
    <ol className="stack" aria-label="Versions">
      {versions.map((v) => (
        <li key={v.id} className="row">
          <p className="card-meta">
            <Link to={versionPath(team, name, v.number)} aria-current={v.number === number ? "page" : undefined}>
              v{v.number}
            </Link>
            <Time at={v.createdAt} />
            {v.note && <span>{v.note}</span>}
          </p>
        </li>
      ))}
    </ol>
  );
}
