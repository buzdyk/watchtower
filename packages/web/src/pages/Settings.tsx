import { type FormEvent, type ReactNode, useEffect, useId, useState } from "react";
import { Link, NavLink, useParams } from "react-router";
import {
  ApiRequestError,
  ApiTimeoutError,
  AutoMerge,
  DEFAULT_TEAM_SETTINGS,
  DevAfterScoping,
  HandoffAfterDev,
  MergeMain,
  type SettingsVersion,
  type TeamSettings,
  UnreadableBodyError,
} from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { PageState } from "../components/PageBody.tsx";
import { SettingsTabs } from "../components/SettingsTabs.tsx";
import { Time } from "../components/Time.tsx";
import { MAIN_TEAM, useTeams, useTeamsFailed } from "../runners.tsx";
import {
  changedKeys,
  holdGlobErrors,
  SETTING_KEYS,
  holdGlobs,
  SETTING_LABELS,
  type SettingKey,
  settingsPath,
  settingsVersionPath,
  valueText,
  threshold,
  wholeNumber,
} from "../settings.ts";
import { topicsOf } from "../topics.ts";
import { useLive } from "../useLive.ts";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function SettingsRoute() {
  const { team = "" } = useParams();
  return <SettingsPage key={team} team={team} />;
}

// The runner settings of a team (ADR 0036): a team picker, a form on the current version, and the list of the
// versions. The form loads once, so a new version while it is open does not change its base: the form tells about the
// new version, and a save then gets 409.
function SettingsPage({ team }: { team: string }) {
  const client = useClient();
  // The current version, or null for a team with no version: GET /teams/:team/settings gives 404.
  const start = useLive(async (): Promise<(SettingsVersion | null)[]> => {
    try {
      return [await client.settings.current(team)];
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 404) return [null];
      throw err;
    }
  });
  const versions = useLive(() => client.settings.versions(team), topicsOf("settings"));
  // The new version goes first in the list, so the list shows it before the next load.
  const saved = (version: SettingsVersion) =>
    versions.update((list) => [version, ...list.filter((v) => v.number !== version.number)]);
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Settings
      </h1>
      <SettingsTabs current="runner" />
      <TeamPicker team={team} />
      <PageState state={start} empty="">
        {([current]) => <SettingsForm team={team} start={current ?? null} newest={versions.data?.[0]?.number} onSaved={saved} />}
      </PageState>
      <section className="bundle-section" aria-labelledby="settings-versions">
        <h2 id="settings-versions" className="section-title">
          Versions
        </h2>
        <PageState state={versions} empty="No version yet.">
          {(list) => <Versions team={team} versions={list} />}
        </PageState>
      </section>
    </section>
  );
}

// The teams of GET /runners (ADR 0033), and the team of the page when the list does not have it.
function TeamPicker({ team }: { team: string }) {
  const runners = useTeams();
  const failed = useTeamsFailed();
  const teams = runners.includes(team) ? runners : [...runners, team];
  return (
    <nav aria-label="Teams">
      <ul className="settings-teams">
        {teams.map((t) => (
          <li key={t}>
            <NavLink to={settingsPath(t)} end>
              {t}
            </NavLink>
          </li>
        ))}
      </ul>
      {failed && (
        <p className="card-meta" role="status">
          Could not load the teams: the list has only {MAIN_TEAM} and the team of this page.
        </p>
      )}
    </nav>
  );
}

// The text of each field of the form. The number fields and the lists of globs keep the text of the user, so a key
// press does not change what the user typed.
type Fields = {
  mergeMain: TeamSettings["mergeMain"];
  handoffAfterDev: TeamSettings["handoffAfterDev"];
  devAfterScoping: TeamSettings["devAfterScoping"];
  autoMerge: TeamSettings["autoMerge"];
  mergeHoldPaths: string;
  fullReviewPaths: string;
  maxRuns: string;
  releaseTestPr: string;
  outputProofThreshold: string;
  lightReviewThreshold: string;
  skimMaxLines: string;
  maxHandoffRounds: string;
};

const fieldsOf = (s: TeamSettings): Fields => ({
  mergeMain: s.mergeMain,
  handoffAfterDev: s.handoffAfterDev,
  devAfterScoping: s.devAfterScoping,
  autoMerge: s.autoMerge,
  mergeHoldPaths: s.mergeHoldPaths.join("\n"),
  fullReviewPaths: s.fullReviewPaths.join("\n"),
  maxRuns: String(s.maxRuns),
  releaseTestPr: s.releaseTestPr === null ? "" : String(s.releaseTestPr),
  outputProofThreshold: String(s.outputProofThreshold),
  lightReviewThreshold: String(s.lightReviewThreshold),
  skimMaxLines: String(s.skimMaxLines),
  maxHandoffRounds: String(s.maxHandoffRounds),
});

// The error of each field that is not valid in the form.
function fieldErrors(fields: Fields): Partial<Record<SettingKey, string>> {
  const errors: Partial<Record<SettingKey, string>> = {};
  for (const key of GLOB_LISTS) {
    const globs = holdGlobErrors(holdGlobs(fields[key]));
    if (globs.length > 0) errors[key] = globs.join(" ");
  }
  const maxRuns = wholeNumber(fields.maxRuns, 1);
  if (maxRuns === null || Number.isNaN(maxRuns)) errors.maxRuns = "Give a whole number of 1 or more.";
  if (Number.isNaN(wholeNumber(fields.releaseTestPr, 1))) errors.releaseTestPr = "Give the number of a PR, or leave it empty.";
  const skimMaxLines = wholeNumber(fields.skimMaxLines, 0);
  if (skimMaxLines === null || Number.isNaN(skimMaxLines)) errors.skimMaxLines = "Give a whole number of 0 or more.";
  const maxHandoffRounds = wholeNumber(fields.maxHandoffRounds, 0);
  if (maxHandoffRounds === null || Number.isNaN(maxHandoffRounds)) errors.maxHandoffRounds = "Give a whole number of 0 or more.";
  for (const key of THRESHOLDS) if (Number.isNaN(threshold(fields[key]))) errors[key] = "Give a number from 0 to 1.";
  return errors;
}

// The settings of the form. Call it only when the form has no error.
const settingsOf = (fields: Fields): TeamSettings => ({
  mergeMain: fields.mergeMain,
  handoffAfterDev: fields.handoffAfterDev,
  devAfterScoping: fields.devAfterScoping,
  autoMerge: fields.autoMerge,
  mergeHoldPaths: holdGlobs(fields.mergeHoldPaths),
  fullReviewPaths: holdGlobs(fields.fullReviewPaths),
  maxRuns: wholeNumber(fields.maxRuns, 1)!,
  releaseTestPr: wholeNumber(fields.releaseTestPr, 1),
  outputProofThreshold: threshold(fields.outputProofThreshold),
  lightReviewThreshold: threshold(fields.lightReviewThreshold),
  skimMaxLines: wholeNumber(fields.skimMaxLines, 0)!,
  maxHandoffRounds: wholeNumber(fields.maxHandoffRounds, 0)!,
});

const THRESHOLDS = ["outputProofThreshold", "lightReviewThreshold"] as const;
// The lists of globs, each a textarea with one glob on each line.
const GLOB_LISTS = ["mergeHoldPaths", "fullReviewPaths"] as const;

const HINTS: Record<SettingKey, string> = {
  mergeMain: "When the runner queues a merge run on an open PR that is behind its base.",
  handoffAfterDev: "Whether the runner queues a handoff run when a dev run ends done with a PR.",
  devAfterScoping: "Whether the runner queues the dev runs when a scoping run ends done.",
  autoMerge: "Whether the runner merges a PR that passes the merge rule.",
  mergeHoldPaths: "One glob on each line, from the repo root. The runner does not merge a PR that changes a path of a glob: a person merges it.",
  fullReviewPaths:
    "One glob on each line, from the repo root. A handoff run gets full review when its branch changes a path of a glob, whatever Jev answers. Empty: no path gives full review.",
  maxRuns: "The most agent turns of the runner at a time, besides the forced slot. The --max-runs flag of serve goes over it.",
  releaseTestPr: "The number of the test PR of the release checks. Empty: a check run has no test tools.",
  outputProofThreshold:
    "From 0 to 1. A handoff run gets output proof, with no screenshots, when Jev gives output proof a probability at or above it. With output proof, the size rule gives skim review to a branch with no more changed lines than the skim size limit, when the PR touches no full review path.",
  lightReviewThreshold:
    "From 0 to 1. A handoff run gets light review when Jev gives light review a probability at or above it, and the PR touches no full review path, unless the size rule gives skim review.",
  skimMaxLines:
    "A whole number of 0 or more. A handoff run with output proof gets skim review when the added and removed lines of its branch are at most this number, and the PR touches no full review path.",
  maxHandoffRounds:
    "A whole number of 0 or more. The most review rounds of a handoff run after its first review: each round fixes the open blockers and reviews the fixes again. After the last round, each open blocker goes to you as a question.",
};

const MAIN_HOLD_HINT = `${HINTS.mergeHoldPaths} With auto merge rules, the list keeps each default hold path of ${MAIN_TEAM}: a save that drops one gets an error.`;
const hintOf = (team: string, key: SettingKey) => (key === "mergeHoldPaths" && team === MAIN_TEAM ? MAIN_HOLD_HINT : HINTS[key]);

const CHOICES = {
  mergeMain: MergeMain.options,
  handoffAfterDev: HandoffAfterDev.options,
  devAfterScoping: DevAfterScoping.options,
  autoMerge: AutoMerge.options,
} as const;

// The key of an issue of a 400: its path is settings.<key>, or settings.<key>.<index> for a glob of a list.
const issueKey = (path: string): SettingKey | null => {
  const [root, key] = path.split(".");
  return root === "settings" && key && key in SETTING_LABELS ? (key as SettingKey) : null;
};

// One Save sends the note and all eleven keys as one new version, with base the number of the current version. newest
// is the number of the newest version of the list, which loads again on a new version.
function SettingsForm({
  team,
  start,
  newest,
  onSaved,
}: {
  team: string;
  start: SettingsVersion | null;
  newest: number | undefined;
  onSaved: (v: SettingsVersion) => void;
}) {
  const client = useClient();
  const id = useId();
  // The version that the form edits: null and the defaults for a team with no version.
  const [base, setBase] = useState<{ number: number | null; settings: TeamSettings }>({
    number: start?.number ?? null,
    settings: start?.settings ?? DEFAULT_TEAM_SETTINGS,
  });
  const [fields, setFields] = useState(() => fieldsOf(base.settings));
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The errors of a 400, at their key. An edit of the key clears its error.
  const [apiErrors, setApiErrors] = useState<Partial<Record<SettingKey, string>>>({});
  // The first key in the form with an error of a 400. It gets focus when the save ends, so that a screen reader reads
  // its error.
  const [focusKey, setFocusKey] = useState<SettingKey | null>(null);
  // The current version after a save got 409 for its base, and the keys that it and the form changed to different
  // values.
  const [conflict, setConflict] = useState<{ number: number; keys: SettingKey[] } | null>(null);
  // The text after a save that the current version has.
  const [saved, setSaved] = useState<string | null>(null);

  const errors = fieldErrors(fields);
  const valid = Object.keys(errors).length === 0;
  const draft = valid ? settingsOf(fields) : null;
  // A team with no version saves the defaults as version 1, so only a team with a version can have no change.
  const unchanged = draft !== null && base.number !== null && changedKeys(base.settings, draft).length === 0;

  // A disabled control cannot get focus, so the focus waits for the end of the save.
  useEffect(() => {
    if (focusKey === null || sending) return;
    document.getElementById(`${id}-${focusKey}`)?.focus();
    setFocusKey(null);
  }, [focusKey, sending, id]);

  const edit = <K extends keyof Fields>(key: K, value: Fields[K]) => {
    setFields((f) => ({ ...f, [key]: value }));
    // The hold-paths error of the api applies only with auto merge rules, so a change of Auto merge clears it too.
    const cleared: string[] = key === "autoMerge" ? [key, "mergeHoldPaths"] : [key];
    setApiErrors((errs) => Object.fromEntries(Object.entries(errs).filter(([k]) => !cleared.includes(k))));
    setSaved(null);
  };

  // The form moves to a version that has the settings of the form.
  const done = (version: SettingsVersion, text: string) => {
    setBase({ number: version.number, settings: version.settings });
    setFields(fieldsOf(version.settings));
    setNote("");
    setSaved(text);
    onSaved(version);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    setSending(true);
    setError(null);
    setApiErrors({});
    setConflict(null);
    setSaved(null);
    try {
      const version = await client.settings.write(team, { base: base.number, note, settings: draft });
      done(version, `Saved version ${version.number}.`);
    } catch (err) {
      const status = err instanceof ApiRequestError ? err.status : null;
      if (status === 400 && err instanceof ApiRequestError) {
        const byKey: Partial<Record<SettingKey, string>> = {};
        const other: string[] = [];
        for (const issue of err.body?.issues ?? []) {
          const key = issueKey(issue.path);
          if (key) byKey[key] = [byKey[key], issue.message].filter(Boolean).join(" ");
          else other.push(issue.path ? `${issue.path}: ${issue.message}` : issue.message);
        }
        setApiErrors(byKey);
        setFocusKey(SETTING_KEYS.find((key) => byKey[key]) ?? null);
        if (other.length > 0 || Object.keys(byKey).length === 0) setError(`Could not save: ${other.join("; ") || errorText(err)}`);
      } else {
        // A 409 for the base: the form moves its base to the current version key by key. A key that the user did not
        // change takes the value of the current version. A key that the user changed keeps the value of the user. A 409 for
        // settings equal to the current version keeps the base. A current version with the settings of the form needs no
        // new save, so the form moves to it with no conflict.
        const now = status === 409 ? await currentVersion(client, team) : null;
        if (now && now.number !== base.number && changedKeys(now.settings, draft).length === 0) {
          done(now, `Version ${now.number} has your settings. It is now the current version of ${team}.`);
        } else if (now && now.number !== base.number) {
          const mine = changedKeys(base.settings, draft);
          const theirs = changedKeys(base.settings, now.settings);
          const different = changedKeys(draft, now.settings);
          setBase({ number: now.number, settings: now.settings });
          setFields(Object.assign(fieldsOf(now.settings), Object.fromEntries(mine.map((key) => [key, fields[key]]))));
          setConflict({ number: now.number, keys: mine.filter((key) => theirs.includes(key) && different.includes(key)) });
        } else if (err instanceof ApiTimeoutError)
          setError(`The API did not answer in ${err.timeoutMs / 1000} s, so the page does not know if it saved the settings. Look in the Versions list before you save again.`);
        // A 2xx is a save: only the body of the answer is not readable.
        else if (err instanceof UnreadableBodyError)
          setError(`The API answered ${err.status}: it saved the settings. The page cannot read the body of the answer: look in the Versions list for the new version.`);
        // The client parses only the body of a 2xx, so a ZodError is a save whose body does not agree with the schema.
        // The web package has no zod import: the name identifies the error.
        else if (err instanceof Error && err.name === "ZodError")
          setError("The API saved the settings. The page cannot read the body of the answer: look in the Versions list for the new version.");
        else setError(`Could not save: ${errorText(err)}`);
      }
    } finally {
      setSending(false);
    }
  };

  // A version that is newer than the base of the form.
  const newer = newest !== undefined && (base.number === null || newest > base.number) ? newest : null;
  const shown = { ...errors, ...apiErrors };
  const control = (key: SettingKey) => ({
    id: `${id}-${key}`,
    disabled: sending,
    "aria-invalid": shown[key] ? true : undefined,
    "aria-describedby": [`${id}-${key}-hint`, shown[key] && `${id}-${key}-error`, key === "releaseTestPr" && team !== MAIN_TEAM && `${id}-${key}-note`]
      .filter(Boolean)
      .join(" "),
  });

  return (
    <section className="bundle-section" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="section-title">
        Current settings
      </h2>
      <p className="card-meta">
        {base.number === null ? (
          <>
            <span className="badge">default</span>
            <span>No version yet. The form shows the default settings.</span>
          </>
        ) : (
          <>
            <span className="badge">current</span>
            <Link to={settingsVersionPath(team, base.number)}>v{base.number}</Link>
          </>
        )}
        {/* The status region stays in the page with no note, so that a screen reader reads the note when it comes. */}
        <span role="status">
          {newer !== null && (
            <>
              {/* In a new tab: the edits stay in this page. */}
              <Link to={settingsVersionPath(team, newer)} target="_blank" rel="noopener">
                v{newer}
              </Link>{" "}
              is now the current version.
            </>
          )}
        </span>
      </p>
      <form className="watch-fields" aria-label={`Settings of team ${team}`} onSubmit={save} noValidate>
        {(Object.keys(CHOICES) as (keyof typeof CHOICES)[]).map((key) => (
          <Field key={key} id={`${id}-${key}`} label={SETTING_LABELS[key]} hint={HINTS[key]} error={shown[key]}>
            <select {...control(key)} value={fields[key]} onChange={(e) => edit(key, e.target.value as Fields[typeof key])}>
              {CHOICES[key].map((choice) => (
                <option key={choice} value={choice}>
                  {choice}
                </option>
              ))}
            </select>
          </Field>
        ))}
        {GLOB_LISTS.map((key) => (
          <Field key={key} id={`${id}-${key}`} label={SETTING_LABELS[key]} hint={hintOf(team, key)} error={shown[key]}>
            <textarea
              {...control(key)}
              className="mono"
              value={fields[key]}
              onChange={(e) => edit(key, e.target.value)}
              rows={Math.max(4, holdGlobs(fields[key]).length + 1)}
              spellCheck={false}
            />
          </Field>
        ))}
        <Field id={`${id}-maxRuns`} label={SETTING_LABELS.maxRuns} hint={HINTS.maxRuns} error={shown.maxRuns}>
          <input {...control("maxRuns")} inputMode="numeric" value={fields.maxRuns} onChange={(e) => edit("maxRuns", e.target.value)} autoComplete="off" />
        </Field>
        <Field
          id={`${id}-releaseTestPr`}
          label={SETTING_LABELS.releaseTestPr}
          hint={HINTS.releaseTestPr}
          error={shown.releaseTestPr}
          note={team !== MAIN_TEAM ? `Only the ${MAIN_TEAM} runner uses this setting.` : undefined}
        >
          <input
            {...control("releaseTestPr")}
            inputMode="numeric"
            value={fields.releaseTestPr}
            onChange={(e) => edit("releaseTestPr", e.target.value)}
            autoComplete="off"
          />
        </Field>
        {THRESHOLDS.map((key) => (
          <Field key={key} id={`${id}-${key}`} label={SETTING_LABELS[key]} hint={HINTS[key]} error={shown[key]}>
            <input {...control(key)} inputMode="decimal" value={fields[key]} onChange={(e) => edit(key, e.target.value)} autoComplete="off" />
          </Field>
        ))}
        <Field id={`${id}-skimMaxLines`} label={SETTING_LABELS.skimMaxLines} hint={HINTS.skimMaxLines} error={shown.skimMaxLines}>
          <input
            {...control("skimMaxLines")}
            inputMode="numeric"
            value={fields.skimMaxLines}
            onChange={(e) => edit("skimMaxLines", e.target.value)}
            autoComplete="off"
          />
        </Field>
        <Field id={`${id}-maxHandoffRounds`} label={SETTING_LABELS.maxHandoffRounds} hint={HINTS.maxHandoffRounds} error={shown.maxHandoffRounds}>
          <input
            {...control("maxHandoffRounds")}
            inputMode="numeric"
            value={fields.maxHandoffRounds}
            onChange={(e) => edit("maxHandoffRounds", e.target.value)}
            autoComplete="off"
          />
        </Field>
        <div className="field">
          <label htmlFor={`${id}-note`}>Note</label>
          <input id={`${id}-note`} value={note} onChange={(e) => setNote(e.target.value)} disabled={sending} autoComplete="off" />
        </div>
        {conflict !== null && (
          <p className="state-error" role="alert">
            Version {conflict.number} is now the current version of {team}. The form shows its values and keeps your
            changes. A new Save writes your changes over version {conflict.number}.
            {conflict.keys.length > 0 &&
              ` Version ${conflict.number} also changed ${conflict.keys.map((k) => SETTING_LABELS[k]).join(", ")} to a different value: the form keeps your value.`}{" "}
            {/* In a new tab: the edits stay in this page. */}
            <Link to={settingsVersionPath(team, conflict.number)} target="_blank" rel="noopener">
              See v{conflict.number}
            </Link>
          </p>
        )}
        {error && (
          <p className="state-error" role="alert">
            {error}
          </p>
        )}
        {saved !== null && (
          <p className="state" role="status">
            {saved}
          </p>
        )}
        <div className="actions">
          <button type="submit" className="primary" disabled={sending || !valid || unchanged}>
            {sending ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </section>
  );
}

// The current version, or null when the read fails or the team has no version.
async function currentVersion(client: ReturnType<typeof useClient>, team: string): Promise<SettingsVersion | null> {
  try {
    return await client.settings.current(team);
  } catch {
    return null;
  }
}

// A label, the control, a hint, a note and the error. The control has the id and its aria-describedby names the
// hint, the error and the note by the id with -hint, -error and -note.
function Field({ id, label, hint, error, note, children }: { id: string; label: string; hint: string; error?: string; note?: string; children: ReactNode }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
      <span id={`${id}-hint`}>{hint}</span>
      {note && <span id={`${id}-note`}>{note}</span>}
      {error && (
        <span id={`${id}-error`} className="field-error">
          {error}
        </span>
      )}
    </div>
  );
}

// Each version, newest first, with its note, its date and the keys that it changed from the version before it.
function Versions({ team, versions, number }: { team: string; versions: SettingsVersion[]; number?: number }) {
  return (
    <ol className="stack" aria-label="Versions">
      {versions.map((v, i) => {
        const before = versions[i + 1]?.number === v.number - 1 ? versions[i + 1]!.settings : null;
        const keys = v.number === 1 ? null : before ? changedKeys(before, v.settings) : undefined;
        return (
          <li key={v.id} className="row">
            <p className="card-meta">
              <Link to={settingsVersionPath(team, v.number)} aria-current={v.number === number ? "page" : undefined}>
                v{v.number}
              </Link>
              {i === 0 && <span className="badge">current</span>}
              <Time at={v.createdAt} />
              {v.note && <span>{v.note}</span>}
              {keys === null && <span>First version</span>}
              {keys && <span>Changed: {keys.map((k) => SETTING_LABELS[k]).join(", ")}</span>}
            </p>
          </li>
        );
      })}
    </ol>
  );
}

export function SettingsVersionRoute() {
  const { team = "", number = "" } = useParams();
  return <SettingsVersionPage key={`${team}/${number}`} team={team} number={Number(number)} />;
}

// One version of the settings of a team: its values, and the keys that changed from the version before it. A
// version does not change, so it loads once. The list of the versions loads again on a new version.
function SettingsVersionPage({ team, number }: { team: string; number: number }) {
  const client = useClient();
  const version = useLive(async () => {
    const v = await client.settings.version(team, number);
    const before = v.number > 1 ? await client.settings.version(team, v.number - 1) : null;
    return [{ v, before }];
  });
  const versions = useLive(() => client.settings.versions(team), topicsOf("settings"));
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Settings of {team} v{Number.isSafeInteger(number) ? number : "?"}
      </h1>
      <PageState state={version} empty="">
        {([loaded]) => <VersionBody team={team} {...loaded!} current={versions.data?.[0]?.number} />}
      </PageState>
      <section className="bundle-section" aria-labelledby="settings-versions">
        <h2 id="settings-versions" className="section-title">
          Versions
        </h2>
        <PageState state={versions} empty="No version yet.">
          {(list) => <Versions team={team} versions={list} number={number} />}
        </PageState>
      </section>
    </section>
  );
}

// The date and the note of a version, its changed keys and its values.
function VersionBody({ team, v, before, current }: { team: string; v: SettingsVersion; before: SettingsVersion | null; current?: number }) {
  return (
    <>
      <p className="card-meta">
        {current === v.number && <span className="badge">current</span>}
        <Time at={v.createdAt} />
        {v.note && <span>{v.note}</span>}
      </p>
      <p className="actions">
        <Link to={settingsPath(team)}>Edit the settings of {team}</Link>
      </p>
      <Changes before={before?.settings ?? null} after={v.settings} number={v.number} />
      <section className="bundle-section" aria-labelledby="settings-values">
        <h2 id="settings-values" className="section-title">
          Values
        </h2>
        <dl className="settings-values">
          {(Object.keys(SETTING_LABELS) as SettingKey[]).map((key) => (
            <div key={key}>
              <dt>{SETTING_LABELS[key]}</dt>
              <dd>
                <Value value={v.settings[key]} />
              </dd>
            </div>
          ))}
        </dl>
      </section>
    </>
  );
}

// The keys that changed from before to after, each with its old and its new value. Version 1 has no version before
// it, so each key is a change with only a new value.
function Changes({ before, after, number }: { before: TeamSettings | null; after: TeamSettings; number: number }) {
  const keys = changedKeys(before, after);
  return (
    <section className="bundle-section" aria-labelledby="settings-changes">
      <h2 id="settings-changes" className="section-title">
        {before ? `Changes from v${number - 1}` : "Changes"}
      </h2>
      {!before && <p className="state">Version 1 sets each key.</p>}
      <ul className="stack" aria-label="Changed keys">
        {keys.map((key) => (
          <li key={key} className="row" aria-label={SETTING_LABELS[key]}>
            <p className="card-meta">
              <strong>{SETTING_LABELS[key]}</strong>
            </p>
            <dl className="settings-values">
              {before && (
                <div>
                  <dt>Old</dt>
                  <dd>
                    <Value value={before[key]} />
                  </dd>
                </div>
              )}
              <div>
                <dt>New</dt>
                <dd>
                  <Value value={after[key]} />
                </dd>
              </div>
            </dl>
          </li>
        ))}
      </ul>
    </section>
  );
}

// The value of a key. A list shows each item on its own line.
function Value({ value }: { value: TeamSettings[SettingKey] }) {
  if (Array.isArray(value) && value.length > 0) {
    return (
      <ul className="settings-list">
        {value.map((item, i) => (
          <li key={i}>
            <code>{item}</code>
          </li>
        ))}
      </ul>
    );
  }
  return <code>{Array.isArray(value) ? "none" : valueText(value)}</code>;
}
