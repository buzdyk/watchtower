import { type FormEvent, type ReactNode, useEffect, useId, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import {
  ApiRequestError,
  ApiTimeoutError,
  AutoMerge,
  defaultTeamSettings,
  DevAfterScoping,
  Effort,
  HandoffAfterDev,
  MergeMain,
  RELEASE_TEST_BRANCH,
  type SettingsVersion,
  type TeamSettings,
  UnreadableBodyError,
} from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { PageState } from "../components/PageBody.tsx";
import { SettingsTabs } from "../components/SettingsTabs.tsx";
import { CodeList } from "../components/TargetRepoLine.tsx";
import { Time } from "../components/Time.tsx";
import { MAIN_TEAM, teamsOf, useLiveReports, useRunners } from "../runners.tsx";
import {
  CHOICE_LABELS,
  changedKeys,
  EFFORT_LABELS,
  MODEL_KINDS,
  runModelEntries,
  runModelText,
  holdGlobErrors,
  SETTING_GROUPS,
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
import { readLastTeam, teamPath, useTeam } from "../team.tsx";
import { topicsOf } from "../topics.ts";
import { useLive } from "../useLive.ts";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function SettingsRoute() {
  const team = useTeam();
  return <SettingsPage key={team} team={team} />;
}

// The runner settings of the team of the context (ADR 0036): a form on the current version, and the list of the versions,
// in a side column on a wide screen. The form loads once, so a new version while it is open does not change its base:
// the form tells about the new version, and a save then gets 409.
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
      <div className="settings-layout">
        <div className="settings-main">
          <PageState state={start} empty="">
            {([current]) => <SettingsForm team={team} start={current ?? null} newest={versions.data?.[0]?.number} onSaved={saved} />}
          </PageState>
        </div>
        <section className="bundle-section settings-side" aria-labelledby="settings-versions">
          <h2 id="settings-versions" className="section-title">
            Versions
          </h2>
          <PageState state={versions} empty="No version yet.">
            {(list) => <Versions team={team} versions={list} />}
          </PageState>
        </section>
      </div>
      {team !== MAIN_TEAM && <DeleteTeam team={team} />}
    </section>
  );
}

export const deleteConfirmText = (team: string) =>
  `Delete team ${team}? Its open watches end, its active runs stop, its open chats close, and its unfiled extractions are dropped. Its tokens are revoked, and its issue rows, settings and runner reports are removed. Its watches and runs stay as history.`;

// The delete of a team that is not WT: the person types the team key, and the page sends DELETE /teams/:team. After the
// delete, the page loads the teams of GET /runners again and goes to the Dashboard of the last team, or of WT when the
// last team is the deleted team.
function DeleteTeam({ team }: { team: string }) {
  const client = useClient();
  const { live } = useRunners();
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
      // A 4xx tells why the api did not delete the team, for example a 404 for a team with no row. A timeout, a 5xx or a body
      // that does not parse leaves the page with no knowledge of the delete.
      if (err instanceof ApiRequestError && err.status < 500) setError(`Could not delete team ${team}: ${err.message}.`);
      else setError(`The page does not know if the API deleted team ${team}. Reload the page and check the teams.`);
      setSending(false);
      return;
    }
    // The team is gone, so a failed load of the teams does not stop the move: the stream loads them again.
    let teams: string[] | null = null;
    try {
      const list = await client.runners.list();
      live.update(() => list);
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

// The text of each field of the form. The number fields and the lists of globs keep the text of the user, so a key
// press does not change what the user typed.
type Fields = {
  mergeMain: TeamSettings["mergeMain"];
  handoffAfterDev: TeamSettings["handoffAfterDev"];
  devAfterScoping: TeamSettings["devAfterScoping"];
  autoMerge: TeamSettings["autoMerge"];
  mergeHoldPaths: string;
  fullReviewPaths: string;
  testPaths: string;
  maxRuns: string;
  maxOpenPrs: string;
  releaseCheckWrites: "off" | "on";
  outputProofThreshold: string;
  lightReviewThreshold: string;
  skimMaxLines: string;
  maxHandoffRounds: string;
  // The text of the model and the effort of each kind of the Run models table. "": the SDK default.
  runModels: Record<ModelKind, { model: string; effort: Effort | "" }>;
  // "": the whole Linear team.
  linearProject: string;
  // "": the Linear team whose key is the team key.
  linearTeam: string;
};

type ModelKind = (typeof MODEL_KINDS)[number];

const fieldsOf = (s: TeamSettings): Fields => ({
  mergeMain: s.mergeMain,
  handoffAfterDev: s.handoffAfterDev,
  devAfterScoping: s.devAfterScoping,
  autoMerge: s.autoMerge,
  mergeHoldPaths: s.mergeHoldPaths.join("\n"),
  fullReviewPaths: s.fullReviewPaths.join("\n"),
  testPaths: s.testPaths.join("\n"),
  maxRuns: String(s.maxRuns),
  maxOpenPrs: s.maxOpenPrs === null ? "" : String(s.maxOpenPrs),
  releaseCheckWrites: s.releaseCheckWrites ? "on" : "off",
  outputProofThreshold: String(s.outputProofThreshold),
  lightReviewThreshold: String(s.lightReviewThreshold),
  skimMaxLines: String(s.skimMaxLines),
  maxHandoffRounds: String(s.maxHandoffRounds),
  runModels: Object.fromEntries(
    MODEL_KINDS.map((kind) => [kind, { model: s.runModels[kind]?.model ?? "", effort: s.runModels[kind]?.effort ?? "" }]),
  ) as Fields["runModels"],
  linearProject: s.linearProject ?? "",
  linearTeam: s.linearTeam ?? "",
});

// The run models of the form. A kind with no model and no effort gets no entry: the SDK default.
const runModelsOf = (fields: Fields["runModels"]): TeamSettings["runModels"] =>
  Object.fromEntries(
    MODEL_KINDS.flatMap((kind) => {
      const model = fields[kind].model.trim();
      const effort = fields[kind].effort;
      return model === "" && effort === "" ? [] : [[kind, { model: model === "" ? null : model, effort: effort === "" ? null : effort }] as const];
    }),
  );

// The error of each field that is not valid in the form.
function fieldErrors(fields: Fields): Partial<Record<SettingKey, string>> {
  const errors: Partial<Record<SettingKey, string>> = {};
  for (const key of GLOB_LISTS) {
    const globs = holdGlobErrors(holdGlobs(fields[key]));
    if (globs.length > 0) errors[key] = globs.join(" ");
  }
  const maxRuns = wholeNumber(fields.maxRuns, 1);
  if (maxRuns === null || Number.isNaN(maxRuns)) errors.maxRuns = "Give a whole number of 1 or more.";
  if (Number.isNaN(wholeNumber(fields.maxOpenPrs, 1))) errors.maxOpenPrs = "Give a whole number of 1 or more, or leave it empty.";
  const skimMaxLines = wholeNumber(fields.skimMaxLines, 0);
  if (skimMaxLines === null || Number.isNaN(skimMaxLines)) errors.skimMaxLines = "Give a whole number of 0 or more.";
  const maxHandoffRounds = wholeNumber(fields.maxHandoffRounds, 0);
  if (maxHandoffRounds === null || Number.isNaN(maxHandoffRounds)) errors.maxHandoffRounds = "Give a whole number of 0 or more.";
  for (const key of THRESHOLDS) if (Number.isNaN(threshold(fields[key]))) errors[key] = "Give a number from 0 to 1.";
  const linearTeam = fields.linearTeam.trim();
  if (linearTeam && !/^[A-Z][A-Z0-9]*$/.test(linearTeam)) errors.linearTeam = "Give a team key of capital letters and digits, for example DEV, or leave it empty.";
  return errors;
}

// The settings of the form. A number field with an error gives null or NaN: check fieldErrors before a save.
const settingsOf = (fields: Fields): TeamSettings => ({
  mergeMain: fields.mergeMain,
  handoffAfterDev: fields.handoffAfterDev,
  devAfterScoping: fields.devAfterScoping,
  autoMerge: fields.autoMerge,
  mergeHoldPaths: holdGlobs(fields.mergeHoldPaths),
  fullReviewPaths: holdGlobs(fields.fullReviewPaths),
  testPaths: holdGlobs(fields.testPaths),
  maxRuns: wholeNumber(fields.maxRuns, 1)!,
  maxOpenPrs: wholeNumber(fields.maxOpenPrs, 1),
  releaseCheckWrites: fields.releaseCheckWrites === "on",
  outputProofThreshold: threshold(fields.outputProofThreshold),
  lightReviewThreshold: threshold(fields.lightReviewThreshold),
  skimMaxLines: wholeNumber(fields.skimMaxLines, 0)!,
  maxHandoffRounds: wholeNumber(fields.maxHandoffRounds, 0)!,
  runModels: runModelsOf(fields.runModels),
  linearProject: fields.linearProject.trim() || null,
  linearTeam: fields.linearTeam.trim() || null,
});

const THRESHOLDS = ["outputProofThreshold", "lightReviewThreshold"] as const;
// The fields of a whole number.
const NUMBERS = ["maxRuns", "maxOpenPrs", "skimMaxLines", "maxHandoffRounds"] as const;
// The lists of globs, each a textarea with one glob on each line.
const GLOB_LISTS = ["mergeHoldPaths", "fullReviewPaths", "testPaths"] as const;

const HINTS: Record<SettingKey, string> = {
  mergeMain: "When the runner queues a merge run on an open PR that is behind its base.",
  handoffAfterDev: "Whether the runner queues a handoff run when a dev run ends done with a PR.",
  devAfterScoping: "Whether the runner queues the dev runs when a scoping run ends done.",
  autoMerge: "Whether the runner merges a PR that passes the merge rule.",
  mergeHoldPaths: "One glob on each line, from the repo root. The runner does not merge a PR that changes a path of a glob: a person merges it.",
  fullReviewPaths:
    "One glob on each line, from the repo root. A handoff run gets full review when its branch changes a path of a glob, whatever Jev answers. Empty: no path gives full review.",
  testPaths:
    "One glob on each line, from the repo root. The lines of a file of a glob are test lines: the size rule does not count them, and Jev gets them apart from the code lines. A path of no glob counts as code. Keep the globs narrow: a glob that matches code takes that code out of the size.",
  maxRuns: "The most agent turns of the runner at a time, besides the forced slot and the chat turns. The --max-runs flag of serve goes over it.",
  maxOpenPrs:
    "The most open PRs of the team: the PRs that are not merged and not closed, and the dev runs that run or are interrupted and have no PR yet. At the limit, the runner starts no new dev run: the open PRs get the runs for their handoffs and merges. A dev run that a person forces does not wait. Empty: no limit.",
  releaseCheckWrites: `On: a check run gets the test tools. They write only to the test PR, the open PR of the branch ${RELEASE_TEST_BRANCH}. The runner opens the PR, its issue and its watch when there is none, and never merges it. Off: a check run only reads.`,
  outputProofThreshold:
    "From 0 to 1. A handoff run gets output proof, with no screenshots, when Jev gives output proof a probability at or above it. With output proof, the size rule gives skim review to a branch with no more changed lines in its code files than the skim size limit, when the PR touches no full review path.",
  lightReviewThreshold:
    "From 0 to 1. A handoff run gets light review when Jev gives light review a probability at or above it, and the PR touches no full review path, unless the size rule gives skim review. A handoff run after a merge run whose range has only merges of the base gets skim review.",
  skimMaxLines:
    "A whole number of 0 or more. A handoff run with output proof gets skim review when the added and removed lines of the code files of its branch are at most this number (the lines of the test paths do not count), and the PR touches no full review path.",
  maxHandoffRounds:
    "A whole number of 0 or more. The most review rounds of a handoff run after its first review: each round fixes the open blockers and reviews the fixes again, and when the run fixes a blocker of the first review, those fixes are round 1. A fix of non-blocking findings alone is no round. After the last round, each open blocker goes to you as a question. With 0, the run fixes no blocker: each blocker of the first review goes to you as a question.",
  linearTeam:
    "The key of the Linear team of this team, for example DEV. Two teams can have the same Linear team when each has its own Linear project. Empty: the Linear team whose key is the key of this team.",
  linearProject:
    "The project URL, its slug ID or the project ID of a Linear project of the Linear team. The runner then syncs and runs only the issues of the team in the project, and puts each new issue in it. An issue that leaves the project leaves the store, and its watch ends. Each sync reads it: a project that is not in the Linear team fails the sync. Empty: the whole Linear team.",
  runModels:
    "The model and the effort of each turn of a run of the kind, and of its search session. An empty model or the default effort: the default of the Agent SDK. A model that the SDK does not know fails the turn. A change applies to the next turn.",
};

const MAIN_HOLD_HINT = `${HINTS.mergeHoldPaths} With auto merge rules, the list keeps each default hold path of ${MAIN_TEAM}: a save that drops one gets an error.`;
const hintOf = (team: string, key: SettingKey) => (key === "mergeHoldPaths" && team === MAIN_TEAM ? MAIN_HOLD_HINT : HINTS[key]);

const CHOICES = {
  mergeMain: MergeMain.options,
  handoffAfterDev: HandoffAfterDev.options,
  devAfterScoping: DevAfterScoping.options,
  autoMerge: AutoMerge.options,
  releaseCheckWrites: ["off", "on"],
} as const;

const isChoice = (key: SettingKey): key is keyof typeof CHOICES => key in CHOICES;
const isGlobList = (key: SettingKey): key is (typeof GLOB_LISTS)[number] => (GLOB_LISTS as readonly string[]).includes(key);
const isThreshold = (key: SettingKey): key is (typeof THRESHOLDS)[number] => (THRESHOLDS as readonly string[]).includes(key);
const isNumber = (key: SettingKey): key is (typeof NUMBERS)[number] => (NUMBERS as readonly string[]).includes(key);

// The key of an issue of a 400: its path is settings.<key>, or settings.<key>.<index> for a glob of a list.
const issueKey = (path: string): SettingKey | null => {
  const [root, key] = path.split(".");
  return root === "settings" && key && key in SETTING_LABELS ? (key as SettingKey) : null;
};

// One Save sends the note and each key of the settings as one new version, with base the number of the current version. newest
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
  // The version that the form edits: null and the defaults of the team for a team with no version.
  const [base, setBase] = useState<{ id: string | null; number: number | null; settings: TeamSettings }>({
    id: start?.id ?? null,
    number: start?.number ?? null,
    settings: start?.settings ?? defaultTeamSettings(team),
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
  // The keys of the form that differ from the base. A field with an error differs: the base has no error.
  const parsed = changedKeys(base.settings, settingsOf(fields));
  const edited = SETTING_KEYS.filter((key) => errors[key] !== undefined || parsed.includes(key));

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
    setBase({ id: version.id, number: version.number, settings: version.settings });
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
          setBase({ id: now.id, number: now.number, settings: now.settings });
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

  // The entries of each list of the base that match no file of the target repo, from the last report of the runner of
  // the team. Only while the runner holds the lease, from a load with no error: a stopped runner does not check the
  // lists, and its released lease keeps its last report. None when the runner checked another version: it did not check
  // the base yet.
  const unmatched = useLiveReports().find((r) => r.team === team)?.report.targetRepo?.unmatchedPaths;
  const checked = unmatched && unmatched.settingsVersionId === base.id ? unmatched : null;
  const warningOf = (key: SettingKey): ReactNode | undefined => {
    if (key !== "mergeHoldPaths" && key !== "fullReviewPaths") return undefined;
    const paths = checked?.[key] ?? [];
    if (paths.length === 0) return null;
    return (
      <>
        In {base.number === null ? "the defaults" : `version ${base.number}`}, these globs match no file of the target repo: <CodeList items={paths} />.
      </>
    );
  };

  // A version that is newer than the base of the form.
  const newer = newest !== undefined && (base.number === null || newest > base.number) ? newest : null;
  const shown = { ...errors, ...apiErrors };
  const control = (key: SettingKey) => ({
    id: `${id}-${key}`,
    disabled: sending,
    "aria-invalid": shown[key] ? true : undefined,
    "aria-describedby": [
      `${id}-${key}-hint`,
      shown[key] && `${id}-${key}-error`,
      key === "releaseCheckWrites" && team !== MAIN_TEAM && `${id}-${key}-note`,
      warningOf(key) != null && `${id}-${key}-warning`,
    ]
      .filter(Boolean)
      .join(" "),
  });

  // An edit of one cell of the Run models table.
  const editModel = (kind: ModelKind, cell: Partial<Fields["runModels"][ModelKind]>) =>
    edit("runModels", { ...fields.runModels, [kind]: { ...fields.runModels[kind], ...cell } });

  // The control of a key: a select with the words of each choice, a textarea of globs, or a narrow field for a number.
  const input = (key: SettingKey) => {
    if (isChoice(key))
      return (
        <select {...control(key)} value={fields[key]} onChange={(e) => edit(key, e.target.value as Fields[typeof key])}>
          {CHOICES[key].map((choice) => (
            <option key={choice} value={choice}>
              {(CHOICE_LABELS[key] as Record<string, string>)[choice]}
            </option>
          ))}
        </select>
      );
    if (isGlobList(key))
      return (
        <textarea
          {...control(key)}
          className="mono"
          value={fields[key]}
          onChange={(e) => edit(key, e.target.value)}
          rows={Math.max(4, holdGlobs(fields[key]).length + 1)}
          spellCheck={false}
        />
      );
    if (isThreshold(key) || isNumber(key))
      return (
        <input
          {...control(key)}
          className="field-narrow"
          inputMode={isThreshold(key) ? "decimal" : "numeric"}
          value={fields[key]}
          onChange={(e) => edit(key, e.target.value)}
          autoComplete="off"
        />
      );
    if (key === "linearTeam")
      return (
        <input
          {...control(key)}
          className="mono"
          placeholder={team}
          value={fields.linearTeam}
          onChange={(e) => edit(key, e.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
      );
    if (key === "linearProject")
      return (
        <input
          {...control(key)}
          className="mono"
          placeholder="whole team"
          value={fields.linearProject}
          onChange={(e) => edit(key, e.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
      );
    if (key === "runModels")
      return (
        <table className="settings-models" aria-describedby={control(key)["aria-describedby"]}>
          <thead>
            <tr>
              <th scope="col">Kind</th>
              <th scope="col">Model</th>
              <th scope="col">Effort</th>
            </tr>
          </thead>
          <tbody>
            {MODEL_KINDS.map((kind, i) => (
              <tr key={kind}>
                <th scope="row">{kind}</th>
                <td>
                  <input
                    id={i === 0 ? control(key).id : `${id}-${key}-${kind}-model`}
                    disabled={sending}
                    aria-invalid={shown[key] ? true : undefined}
                    aria-label={`Model of ${kind} runs`}
                    className="mono"
                    placeholder="default"
                    value={fields.runModels[kind].model}
                    onChange={(e) => editModel(kind, { model: e.target.value })}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </td>
                <td>
                  <select
                    id={`${id}-${key}-${kind}-effort`}
                    disabled={sending}
                    aria-label={`Effort of ${kind} runs`}
                    value={fields.runModels[kind].effort}
                    onChange={(e) => editModel(kind, { effort: e.target.value as Effort | "" })}
                  >
                    <option value="">Default</option>
                    {Effort.options.map((effort) => (
                      <option key={effort} value={effort}>
                        {EFFORT_LABELS[effort]}
                      </option>
                    ))}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      );
    return null;
  };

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
      <form className="watch-fields settings-form" aria-label={`Settings of team ${team}`} onSubmit={save} noValidate>
        {SETTING_GROUPS.map((group) => (
          <fieldset key={group.title} className="settings-group">
            <legend>
              <h3 className="settings-group-title">{group.title}</h3>
            </legend>
            {group.keys.map((key) => (
              <Field
                key={key}
                id={`${id}-${key}`}
                label={SETTING_LABELS[key]}
                hint={hintOf(team, key)}
                error={shown[key]}
                warning={warningOf(key)}
                note={key === "releaseCheckWrites" && team !== MAIN_TEAM ? `Only the ${MAIN_TEAM} runner uses this setting.` : undefined}
              >
                {input(key)}
              </Field>
            ))}
          </fieldset>
        ))}
        {/* The save bar stays at the bottom of the screen, so the note, Save and the changed keys show with each field. */}
        <div className="settings-save">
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
            <span className="settings-changed">
              {/* A team with no version saves each key as version 1, whatever the edits. */}
              {base.number === null && "No version yet: Save writes version 1 with each key. "}
              {edited.length > 0
                ? `${edited.length} ${edited.length === 1 ? "key" : "keys"} changed: ${edited.map((k) => SETTING_LABELS[k]).join(", ")}`
                : base.number !== null && "No change"}
            </span>
          </div>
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

// A label, the control, a hint, a note, the error and a warning. The control has the id and its aria-describedby names
// the hint, the error, the note and the warning by the id with -hint, -error, -note and -warning. A field that can warn
// has warning null while it has no warning: its status stays in the page, so that a screen reader reads a warning that
// a later report brings.
function Field({
  id,
  label,
  hint,
  error,
  note,
  warning,
  children,
}: {
  id: string;
  label: string;
  hint: string;
  error?: string;
  note?: string;
  warning?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
      <span id={`${id}-hint`} className="field-hint">
        {hint}
      </span>
      {note && (
        <span id={`${id}-note`} className="field-hint">
          {note}
        </span>
      )}
      {error && (
        <span id={`${id}-error`} className="field-error">
          {error}
        </span>
      )}
      {warning !== undefined && (
        <span id={`${id}-warning`} role="status" className="field-warn">
          {warning}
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
  const team = useTeam();
  const { number = "" } = useParams();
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
      <Changes team={team} before={before?.settings ?? null} after={v.settings} number={v.number} />
      <section className="bundle-section" aria-labelledby="settings-values">
        <h2 id="settings-values" className="section-title">
          Values
        </h2>
        <dl className="settings-values">
          {SETTING_KEYS.map((key) => (
            <div key={key}>
              <dt>{SETTING_LABELS[key]}</dt>
              <dd>
                <Value team={team} setting={key} value={v.settings[key]} />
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
function Changes({ team, before, after, number }: { team: string; before: TeamSettings | null; after: TeamSettings; number: number }) {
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
                    <Value team={team} setting={key} value={before[key]} />
                  </dd>
                </div>
              )}
              <div>
                <dt>New</dt>
                <dd>
                  <Value team={team} setting={key} value={after[key]} />
                </dd>
              </div>
            </dl>
          </li>
        ))}
      </ul>
    </section>
  );
}

// The value of a key. A list shows each item on its own line, and run models each kind on its own line.
function Value({ team, setting, value }: { team: string; setting: SettingKey; value: TeamSettings[SettingKey] }) {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const entries = runModelEntries(value);
    if (entries.length === 0) return <code>none</code>;
    return (
      <ul className="settings-list">
        {entries.map(([kind, entry]) => (
          <li key={kind}>
            <code>
              {kind}: {runModelText(entry)}
            </code>
          </li>
        ))}
      </ul>
    );
  }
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
  return <code>{Array.isArray(value) ? "none" : valueText(setting, value, team)}</code>;
}
