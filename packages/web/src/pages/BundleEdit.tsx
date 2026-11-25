import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { ApiRequestError, type BundleFile } from "@watchtower/contract";
import { diffFiles, diffPath, pathErrors, rebaseFiles, versionPath } from "../bundles.ts";
import { useClient } from "../client.tsx";
import { PageState } from "../components/PageBody.tsx";
import { BundlesBack } from "../components/SettingsTabs.tsx";
import { useLive } from "../useLive.ts";
import { useTeam } from "../team.tsx";

export function BundleEditRoute() {
  const { name = "" } = useParams();
  const [params] = useSearchParams();
  const restore = params.get("restore");
  return <BundleEditPage key={`${name}/${restore}`} name={name} restore={restore === null ? null : Number(restore)} />;
}

// What the editor starts from. base: the number of the current version, null for a bundle with no version. files: the
// files of the editor at the start, the files of the version to restore or else of the base.
type Start = { base: number | null; baseFiles: BundleFile[]; files: BundleFile[]; note: string };

// The editor loads once: a new version while it is open does not change its base, so a save then gets 409. After the
// 409, the user can move the base to the current version.
function BundleEditPage({ name, restore }: { name: string; restore: number | null }) {
  const client = useClient();
  const start = useLive(async (): Promise<Start[]> => {
    const current = (await client.bundles.versions(name))[0] ?? null;
    const baseFiles = current ? (await client.bundles.version(name, current.number)).files : [];
    if (restore === null) return [{ base: current?.number ?? null, baseFiles, files: baseFiles, note: "" }];
    const { files } = await client.bundles.version(name, restore);
    return [{ base: current?.number ?? null, baseFiles, files, note: `Restore of v${restore}` }];
  });
  return (
    <section className="page" aria-labelledby="page-title">
      <BundlesBack />
      <h1 id="page-title" tabIndex={-1}>
        Edit {name}
      </h1>
      <PageState state={start} empty="">
        {([s]) => <Editor name={name} start={s!} />}
      </PageState>
    </section>
  );
}

// A file of the editor. key: stays the same when the path changes.
type Draft = BundleFile & { key: number };

const LEAVE = "Leave the page? Your edits are not saved.";

// The media query of the two columns of the editor: the same as the rule of .bundle-editor in styles.css.
const TWO_COLUMNS = "(min-width: 900px)";

// What the user moved the base to after a 409: number, and the paths whose change in that version the edits replace.
type Rebased = { number: number; kept: string[] };

// The edits stay in the page until Save. One Save sends all the files and the note as one new version.
function Editor({ name, start: first }: { name: string; start: Start }) {
  const team = useTeam();
  const client = useClient();
  const navigate = useNavigate();
  const id = useId();
  const nextKey = useRef(first.files.length);
  // The base of the editor, and the files at the start moved to it: a move of the base after a 409 changes them.
  const [start, setStart] = useState(first);
  const [files, setFiles] = useState<Draft[]>(() => first.files.map((f, key) => ({ ...f, key })));
  const [selected, setSelected] = useState<number | null>(null);
  const [note, setNote] = useState(start.note);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  // The key of the file that Add file made, so that its path gets the focus.
  const added = useRef<number | null>(null);
  // The number of the version that is current after a save got 409 for its base.
  const [conflict, setConflict] = useState<number | null>(null);
  const [rebasing, setRebasing] = useState(false);
  const [rebased, setRebased] = useState<Rebased | null>(null);
  // While a save or a move of the base is in flight, no edit can come.
  const busy = sending || rebasing;

  const errors = pathErrors(files.map((f) => f.path));
  const invalid = errors.some(Boolean);
  const plain = files.map(({ path, content, executable }) => ({ path, content, executable }));
  const changes = invalid ? null : diffFiles(start.baseFiles, plain, false);
  // Save needs a change from the base. The prompt before a leave needs an edit of the user: a restore starts with a
  // change from the base.
  const unchanged = changes !== null && changes.length === 0;
  const edited = invalid || diffFiles(start.files, plain, false).length > 0 || note !== start.note;
  useLeavePrompt(edited);

  const open = files.find((f) => f.key === selected) ?? null;
  const change = (key: number, edit: Partial<BundleFile>) => setFiles((list) => list.map((f) => (f.key === key ? { ...f, ...edit } : f)));
  const select = (key: number | null) => {
    added.current = null;
    setSelected(key);
  };
  // A pick in the file list. In one column the open file is below the file list and the changes, out of the screen
  // on a phone: the page scrolls to it. In two columns it is beside the file list.
  const pick = (key: number) => {
    select(key);
    if (!window.matchMedia(TWO_COLUMNS).matches) mainRef.current?.scrollIntoView({ block: "start" });
  };
  const add = () => {
    const key = nextKey.current++;
    setFiles((list) => [...list, { key, path: "", content: "", executable: false }]);
    select(key);
    added.current = key;
  };
  // The fields of the file go away, so the focus goes to Add file and not to the body.
  const remove = (key: number) => {
    setFiles((list) => list.filter((f) => f.key !== key));
    select(null);
    addRef.current?.focus();
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setSending(true);
    setError(null);
    setConflict(null);
    setRebased(null);
    try {
      const version = await client.bundles.write(name, { base: start.base, note, files: plain });
      navigate(versionPath(team, name, version.number));
    } catch (err) {
      const message = errorMessage(err);
      const now = err instanceof ApiRequestError && err.status === 409 ? await currentNumber(client, name) : null;
      if (now !== null && now !== start.base) setConflict(now);
      else setError(`Could not save: ${message}`);
      setSending(false);
    }
  };

  // Move the base to the current version: read it again, as a newer version can come after the 409. The files that
  // the user did not change take the files of that version, and each edit of the user stays.
  const rebase = async () => {
    setRebasing(true);
    setError(null);
    try {
      const now = await currentNumber(client, name);
      if (now === null) throw new Error("could not read the current version");
      const { files: current } = await client.bundles.version(name, now);
      const moved = rebaseFiles(start.baseFiles, plain, current);
      const keys = new Map(files.map((f) => [f.path, f.key]));
      const drafts = moved.files.map((f) => ({ ...f, key: keys.get(f.path) ?? nextKey.current++ }));
      setFiles(drafts);
      if (!drafts.some((f) => f.key === selected)) select(null);
      setStart({ ...start, base: now, baseFiles: current, files: rebaseFiles(start.baseFiles, start.files, current).files });
      setConflict(null);
      setRebased({ number: now, kept: moved.kept });
    } catch (err) {
      setError(`Could not move the base: ${errorMessage(err)}`);
    }
    setRebasing(false);
  };

  return (
    <>
      <p className="card-meta">
        <span>{start.base === null ? "No version yet" : `Based on v${start.base}`}</span>
        {start.note && <span>{start.note}</span>}
      </p>
      {/* On a wide screen the open file is beside the files and the changes, so that a long file does not push the changes down. */}
      <div className="bundle-editor">
        <div className="bundle-editor-side">
          <section aria-labelledby={`${id}-files`}>
            <h2 id={`${id}-files`} className="section-title">
              Files
            </h2>
            <ul className="stack" aria-label="Files">
              {files.map((f, i) => (
                <li key={f.key} className="row bundle-file-row">
                  <button type="button" className="link-button mono" aria-pressed={f.key === selected} onClick={() => pick(f.key)}>
                    {f.path || "(no path)"}
                  </button>
                  {f.executable && <span className="badge">executable</span>}
                  {errors[i] && <span className="field-error">Path not valid</span>}
                </li>
              ))}
            </ul>
            <div className="actions">
              <button ref={addRef} type="button" className="secondary" onClick={add} disabled={busy}>
                Add file
              </button>
            </div>
          </section>
          <section className="bundle-section" aria-labelledby={`${id}-changes`}>
            <h2 id={`${id}-changes`} className="section-title">
              Changes
            </h2>
            {changes === null ? (
              <p className="state">Fix the paths that are not valid.</p>
            ) : changes.length === 0 ? (
              <p className="state">{start.base === null ? "No file yet." : `No change from v${start.base}.`}</p>
            ) : (
              <ul className="stack" aria-label="Changes">
                {changes.map((c) => (
                  <li key={c.path} className="row">
                    <p className="card-meta">
                      <span className={`badge badge-${c.kind}`}>{c.kind}</span>
                      <span className="mono">{c.path}</span>
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
        <div ref={mainRef} className="bundle-editor-main">
          {open ? (
            <FileFields
              key={open.key}
              file={open}
              error={errors[files.indexOf(open)] ?? null}
              disabled={busy}
              focusPath={open.key === added.current}
              onChange={(edit) => change(open.key, edit)}
              onRemove={() => remove(open.key)}
            />
          ) : (
            <p className="state">Pick a file to edit it, or add a file.</p>
          )}
        </div>
      </div>
      <form className="watch-fields bundle-save-bar" aria-label="Save the version" onSubmit={save} noValidate>
        {conflict !== null && (
          <p className="state-error" role="alert">
            Version {conflict} is now the current version of {name}. Your edits are kept.{" "}
            {/* In a new tab: the edits stay in this page. */}
            {start.base !== null && (
              <Link to={diffPath(team, name, start.base, conflict)} target="_blank" rel="noopener">
                See the diff from v{start.base} to v{conflict}
              </Link>
            )}{" "}
            <button type="button" className="secondary" onClick={rebase} disabled={busy || invalid}>
              {rebasing ? "Moving…" : `Move the base to v${conflict}`}
            </button>
          </p>
        )}
        {rebased && (
          <p className="state" role="status">
            The base is now v{rebased.number}. Your edits are kept, and the files that you did not change are the files of v
            {rebased.number}.
            {rebased.kept.length > 0 && ` v${rebased.number} also changed these files, and your edits replace its changes: ${rebased.kept.join(", ")}.`}
          </p>
        )}
        {error && (
          <p className="state-error" role="alert">
            {error}
          </p>
        )}
        <div className="field">
          <label htmlFor={`${id}-note`}>Note</label>
          <input id={`${id}-note`} value={note} onChange={(e) => setNote(e.target.value)} disabled={busy} autoComplete="off" />
        </div>
        <div className="actions">
          <button type="submit" className="primary" disabled={busy || invalid || unchanged || files.length === 0}>
            {sending ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </>
  );
}

// The text of a failed save. A 400 gives each issue of the body with its path: the error of the body is only
// "validation failed".
function errorMessage(err: unknown): string {
  const issues = err instanceof ApiRequestError && err.status === 400 ? (err.body?.issues ?? []) : [];
  if (issues.length) return issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ");
  return err instanceof Error ? err.message : String(err);
}

// The number of the current version, or null when the read fails.
async function currentNumber(client: ReturnType<typeof useClient>, name: string): Promise<number | null> {
  try {
    return (await client.bundles.versions(name))[0]?.number ?? null;
  } catch {
    return null;
  }
}

// disabled: on while Save is in flight, so that no edit comes after the files that the save sends. focusPath: the
// path gets the focus when the fields show.
function FileFields({
  file,
  error,
  disabled,
  focusPath,
  onChange,
  onRemove,
}: {
  file: BundleFile;
  error: string | null;
  disabled: boolean;
  focusPath: boolean;
  onChange: (edit: Partial<BundleFile>) => void;
  onRemove: () => void;
}) {
  const id = useId();
  const pathRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusPath) pathRef.current?.focus();
  }, [focusPath]);
  return (
    <fieldset className="watch-fields bundle-file-fields" disabled={disabled}>
      <legend className="visually-hidden">File {file.path}</legend>
      <div className="field">
        <label htmlFor={`${id}-path`}>Path</label>
        <input
          ref={pathRef}
          id={`${id}-path`}
          className="mono"
          value={file.path}
          onChange={(e) => onChange({ path: e.target.value })}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-path-error` : undefined}
        />
        {error && (
          <span id={`${id}-path-error`} className="field-error">
            {error}
          </span>
        )}
      </div>
      <label className="bundle-check">
        <input type="checkbox" checked={file.executable} onChange={(e) => onChange({ executable: e.target.checked })} />
        Executable
      </label>
      <div className="field bundle-content">
        <label htmlFor={`${id}-content`}>Content</label>
        <textarea
          id={`${id}-content`}
          className="mono"
          value={file.content}
          onChange={(e) => onChange({ content: e.target.value })}
          rows={24}
          spellCheck={false}
        />
      </div>
      <button type="button" className="secondary" onClick={onRemove}>
        Remove file
      </button>
    </fieldset>
  );
}

// While on, the page asks before it leaves: on a close or a reload of the tab, and on a click on a link of the app.
// The app has no data router, so the back button of the browser does not ask.
function useLeavePrompt(on: boolean) {
  useEffect(() => {
    if (!on) return;
    const unload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    // In the capture phase on the document, before the click handler of a router link, which does nothing when the
    // default is prevented. A link that opens in another tab does not leave the page, so it gets no prompt.
    const click = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      const target = link?.getAttribute("target");
      if (target && target !== "_self") return;
      if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
      if (!window.confirm(LEAVE)) event.preventDefault();
    };
    window.addEventListener("beforeunload", unload);
    document.addEventListener("click", click, true);
    return () => {
      window.removeEventListener("beforeunload", unload);
      document.removeEventListener("click", click, true);
    };
  }, [on]);
}
