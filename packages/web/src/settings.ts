import { type Effort, HOLD_GLOB_MESSAGE, INT4_MAX, isHoldGlob, MODEL_KINDS, type TeamSettings } from "@watchtower/contract";
import { teamPath } from "./team.tsx";

// The runner settings of each team (ADR 0036): the groups of the form, each with its heading and its keys.
export const SETTING_GROUPS = [
  { title: "Merge", keys: ["mergeMain", "autoMerge", "mergeHoldPaths"] },
  { title: "Flow", keys: ["handoffAfterDev", "devAfterScoping"] },
  { title: "Review", keys: ["fullReviewPaths", "testPaths", "outputProofThreshold", "lightReviewThreshold", "skimMaxLines", "maxHandoffRounds"] },
  { title: "Capacity", keys: ["maxRuns", "maxOpenPrs"] },
  { title: "Release checks", keys: ["releaseCheckWrites"] },
  { title: "Models", keys: ["runModels"] },
  { title: "Linear", keys: ["linearTeam", "linearProject"] },
] as const satisfies readonly { title: string; keys: readonly (keyof TeamSettings)[] }[];

// The keys in the order of the form, with the label of each.
export const SETTING_KEYS = SETTING_GROUPS.flatMap((group) => group.keys);

export type SettingKey = (typeof SETTING_KEYS)[number];

export const SETTING_LABELS: Record<SettingKey, string> = {
  mergeMain: "Merge main",
  handoffAfterDev: "Handoff after dev",
  devAfterScoping: "Dev after scoping",
  autoMerge: "Auto merge",
  mergeHoldPaths: "Merge hold paths",
  fullReviewPaths: "Full review paths",
  testPaths: "Test paths",
  maxRuns: "Max runs",
  maxOpenPrs: "Max open PRs",
  releaseCheckWrites: "Check run writes",
  outputProofThreshold: "Output proof threshold",
  lightReviewThreshold: "Light review threshold",
  skimMaxLines: "Skim size limit",
  maxHandoffRounds: "Max handoff rounds",
  runModels: "Run models",
  linearProject: "Linear project",
  linearTeam: "Linear team",
};

// The rows of the Run models table: the model kinds of the contract, in its order.
export { MODEL_KINDS };

// The words of each effort of the Run models table. The empty value is the SDK default.
export const EFFORT_LABELS: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

// The words of each choice of a select of the form.
export const CHOICE_LABELS = {
  mergeMain: { never: "Never", conflicts: "When the merge has conflicts", always: "On each new commit of the base" },
  handoffAfterDev: { auto: "Automatic", manual: "Manual" },
  devAfterScoping: { auto: "Automatic", manual: "Manual" },
  autoMerge: { never: "Never", rules: "By the merge rule" },
  releaseCheckWrites: { off: "Off: a check run only reads", on: "On: a check run writes to the test PR" },
} as const satisfies { [K in "mergeMain" | "handoffAfterDev" | "devAfterScoping" | "autoMerge"]: Record<TeamSettings[K], string> } & {
  releaseCheckWrites: Record<"off" | "on", string>;
};

export const settingsPath = (team: string) => teamPath(team, "/settings");
export const settingsVersionPath = (team: string, number: number) => `${settingsPath(team)}/versions/${number}`;

// The value as JSON with the keys of each object in sorted order: the store does not keep the order of the kinds of
// runModels. The order of the items of a list counts.
const sortedJson = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
const same = (a: unknown, b: unknown) => sortedJson(a) === sortedJson(b);

// The keys whose value differs from before to after, in the order of the form. With no before, each key: the first
// version sets all the keys. The order of the globs of a list counts, as in the api.
export const changedKeys = (before: TeamSettings | null, after: TeamSettings): SettingKey[] =>
  SETTING_KEYS.filter((key) => !before || !same(before[key], after[key]));

// The model and the effort of a run kind as text: "default" for a null field.
export const runModelText = (entry: { model: string | null; effort: Effort | null }): string =>
  `${entry.model ?? "default model"}, ${entry.effort === null ? "default effort" : `${EFFORT_LABELS[entry.effort].toLowerCase()} effort`}`;

// The entries of run models in the order of MODEL_KINDS, the order of the Run models table. The store does not keep the
// order of the kinds.
export const runModelEntries = (value: TeamSettings["runModels"]) =>
  MODEL_KINDS.flatMap((kind) => (value[kind] ? [[kind, value[kind]] as const] : []));

// The words of a null value of each key that can be null.
const NULL_TEXT = { maxOpenPrs: "no limit", linearProject: "whole team" } as const;

// The value of the key as text. A list gives one item on each line, and run models one kind on each line. A null is
// the words of NULL_TEXT: no limit of maxOpenPrs, the whole team of linearProject. A null linearTeam is the team key.
export const valueText = (key: SettingKey, value: TeamSettings[SettingKey], team: string): string =>
  value === null
    ? key === "linearTeam"
      ? team
      : ((NULL_TEXT as Partial<Record<SettingKey, string>>)[key] ?? "none")
    : typeof value === "boolean"
      ? value
        ? "on"
        : "off"
      : Array.isArray(value)
        ? value.join("\n")
        : typeof value === "object"
          ? runModelEntries(value).map(([kind, entry]) => `${kind}: ${runModelText(entry)}`).join("\n") || "none"
          : String(value);

// The globs of the text of a list of globs (the merge hold paths, the full review paths, the test paths): one on each line. A blank
// line is not a glob.
export const holdGlobs = (text: string): string[] => text.split("\n").filter((line) => line.trim() !== "");

// The error of each glob that the merge check does not support, with its number in the list.
export const holdGlobErrors = (globs: string[]): string[] =>
  globs.flatMap((glob, i) => (isHoldGlob(glob) ? [] : [`Glob ${i + 1} (${glob.trim() || "blank"}): ${HOLD_GLOB_MESSAGE}.`]));

// The number of a number field. Null for an empty field. NaN for a value that is not a whole number from min to
// INT4_MAX.
export function wholeNumber(text: string, min: number): number | null {
  if (text.trim() === "") return null;
  const n = /^\d+$/.test(text.trim()) ? Number(text.trim()) : NaN;
  return Number.isSafeInteger(n) && n >= min && n <= INT4_MAX ? n : NaN;
}

// The number of a threshold field: a decimal number from 0 to 1, with an exponent or not. String gives the exponent
// form for a small number, for example 1e-7, so the form loads a stored value with it. The decimal mark is "." or ",":
// the decimal keypad of a phone in some locales has only ",". NaN for an empty field or another value.
export function threshold(text: string): number {
  const t = text.trim().replace(",", ".");
  const n = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(t) ? Number(t) : NaN;
  return n >= 0 && n <= 1 ? n : NaN;
}
