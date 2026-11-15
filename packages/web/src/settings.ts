import { HOLD_GLOB_MESSAGE, INT4_MAX, isHoldGlob, type TeamSettings } from "@watchtower/contract";

// The runner settings of each team (ADR 0036): the keys in the order of the form, with the label of each.
export const SETTING_KEYS = [
  "mergeMain",
  "handoffAfterDev",
  "devAfterScoping",
  "autoMerge",
  "mergeHoldPaths",
  "fullReviewPaths",
  "maxRuns",
  "releaseTestPr",
  "outputProofThreshold",
  "lightReviewThreshold",
  "skimMaxLines",
  "maxHandoffRounds",
] as const satisfies readonly (keyof TeamSettings)[];

export type SettingKey = (typeof SETTING_KEYS)[number];

export const SETTING_LABELS: Record<SettingKey, string> = {
  mergeMain: "Merge main",
  handoffAfterDev: "Handoff after dev",
  devAfterScoping: "Dev after scoping",
  autoMerge: "Auto merge",
  mergeHoldPaths: "Merge hold paths",
  fullReviewPaths: "Full review paths",
  maxRuns: "Max runs",
  releaseTestPr: "Release test PR",
  outputProofThreshold: "Output proof threshold",
  lightReviewThreshold: "Light review threshold",
  skimMaxLines: "Skim size limit",
  maxHandoffRounds: "Max handoff rounds",
};

export const settingsPath = (team: string) => `/settings/${encodeURIComponent(team)}`;
export const settingsVersionPath = (team: string, number: number) => `${settingsPath(team)}/versions/${number}`;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// The keys whose value differs from before to after, in the order of the form. With no before, each key: the first
// version sets all the keys. The order of the globs of a list counts, as in the api.
export const changedKeys = (before: TeamSettings | null, after: TeamSettings): SettingKey[] =>
  SETTING_KEYS.filter((key) => !before || !same(before[key], after[key]));

// The value of a key as text. A list gives one item on each line.
export const valueText = (value: TeamSettings[SettingKey]): string =>
  value === null ? "none" : Array.isArray(value) ? value.join("\n") : String(value);

// The globs of the text of a list of globs (the merge hold paths, the full review paths): one on each line. A blank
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
