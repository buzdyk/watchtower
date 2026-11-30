import { z } from "zod";
import { Id, Team, Timestamp } from "./base.ts";
import { BundleName } from "./runs.ts";

// --- Bundles -----------------------------------------------------------------

// The instructions of the runs (ADR 0034). A bundle is a named set of files: skills, bindings and scripts, at the
// paths that the skills use. Each write makes a new version, and a version does not change. Each team has one bundle.

// A lone UTF-16 surrogate: a string with one is not valid UTF-8 text.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// The text of a bundle: a path, a content or a note. The store keeps it exactly, so the api refuses text that it
// cannot keep: the character U+0000, and a lone UTF-16 surrogate (text that is not valid UTF-8).
export const BundleText = z
  .string()
  .refine((text) => !text.includes("\u0000"), { message: "the text has the character U+0000" })
  .refine((text) => !LONE_SURROGATE.test(text), { message: "the text is not valid UTF-8: it has a lone UTF-16 surrogate" });

// The largest length of a path of a bundle file, in characters.
export const BUNDLE_PATH_MAX = 1024;

// A relative path with "/" between its segments: no leading or trailing "/", no empty segment, no "." or ".."
// segment and no "\". It is BundleText, of at most BUNDLE_PATH_MAX characters.
export const BundlePath = BundleText.min(1)
  .max(BUNDLE_PATH_MAX)
  .refine((path) => !path.includes("\\") && path.split("/").every((s) => s !== "" && s !== "." && s !== ".."), {
    message: 'a relative path with "/" between its segments, with no "..", "." or empty segment',
  });

// The directories of the files of a version that a run loads and make skills writes. Each other path of a version
// stays in the store: the runner and make skills skip it.
export const BUNDLE_LOADED_DIRS = ["docs/skills/", "docs/agents/", "scripts/"] as const;

// The name of each skill of the paths of a version: a directory of docs/skills/ with a SKILL.md
// (docs/skills/<name>/SKILL.md), in the order of the names. The order of the paths puts grill-pr-review before
// grill-pr, because "-" comes before "/".
export const bundleSkills = (paths: string[]): string[] =>
  paths
    .flatMap((path) => {
      const parts = path.split("/");
      return parts.length === 4 && parts[0] === "docs" && parts[1] === "skills" && parts[3] === "SKILL.md" ? [parts[2]!] : [];
    })
    .toSorted();

// executable: the file has the mode 755 when a run loads it, for example a script.
export const BundleFile = z.object({ path: BundlePath, content: BundleText, executable: z.boolean() });

// The largest content of a file, in UTF-8 bytes. The largest version: the contents of its files and its note, in
// UTF-8 bytes. A write above one of them gets 413.
export const BUNDLE_FILE_MAX_BYTES = 1024 * 1024;
export const BUNDLE_VERSION_MAX_BYTES = 8 * 1024 * 1024;
// The largest count of files of a version. A write with more gets 400.
export const BUNDLE_FILES_MAX = 1000;

// number: 1 for the first version of the bundle, then 2, 3... files: in path order.
export const BundleVersion = z.object({
  id: Id,
  bundle: BundleName,
  number: z.number().int().min(1),
  note: z.string(),
  createdAt: Timestamp,
  files: z.array(BundleFile),
});

export const BundleVersionSummary = BundleVersion.omit({ files: true });

// current: the newest version, null for a bundle with no version. files: the count of the files of current, 0 for a
// bundle with no version. skills: the names of the skills of current (bundleSkills), in name order, none for a bundle
// with no version. teams: the teams whose bundle it is.
export const Bundle = z.object({
  name: BundleName,
  current: BundleVersionSummary.nullable(),
  files: z.number().int().min(0),
  skills: z.array(z.string()),
  teams: z.array(Team),
});

export const CreateBundle = z.object({ name: BundleName });

// The paths of the files that make a write a 400: two files of one path, or a file at the path of a directory
// of another file. The web editor marks the same paths before a save.
export function clashingPaths(files: { path: string }[]): string[] {
  const paths = new Set(files.map((f) => f.path));
  const seen = new Set<string>();
  const clashes = new Set<string>();
  for (const { path } of files) {
    if (seen.has(path)) clashes.add(path);
    seen.add(path);
    const segments = path.split("/");
    for (let i = 1; i < segments.length; i++) {
      const dir = segments.slice(0, i).join("/");
      if (paths.has(dir)) clashes.add(dir);
    }
  }
  return [...clashes];
}

// base: the number of the current version, null for the first version. A write with another base gets 409, so a
// write does not overwrite a version that the writer did not read.
export const WriteBundleVersion = z
  .object({
    base: z.number().int().min(1).nullable(),
    note: BundleText,
    files: z.array(BundleFile).min(1).max(BUNDLE_FILES_MAX),
  })
  .superRefine((input, ctx) => {
    const clashes = clashingPaths(input.files);
    if (clashes.length) {
      ctx.addIssue({ code: "custom", path: ["files"], message: `two files of one path, or a file at the path of a directory: ${clashes.join(", ")}` });
    }
  });

export const SetTeamBundle = z.object({ bundle: BundleName });

export type BundlePath = z.infer<typeof BundlePath>;
export type BundleFile = z.infer<typeof BundleFile>;
export type BundleVersion = z.infer<typeof BundleVersion>;
export type BundleVersionSummary = z.infer<typeof BundleVersionSummary>;
export type Bundle = z.infer<typeof Bundle>;
export type CreateBundle = z.input<typeof CreateBundle>;
export type WriteBundleVersion = z.input<typeof WriteBundleVersion>;
export type SetTeamBundle = z.input<typeof SetTeamBundle>;
