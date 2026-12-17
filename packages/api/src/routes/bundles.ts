import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, inArray, like } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  type Bundle,
  BUNDLE_FILE_MAX_BYTES,
  BUNDLE_FILES_MAX,
  BUNDLE_PATH_MAX,
  BUNDLE_VERSION_MAX_BYTES,
  type BundleFile,
  type BundleVersion,
  type BundleVersionSummary,
  bundleSkills,
  checkHandoffFiles,
  CreateBundle,
  INT4_MAX,
  SetTeamBundle,
  type Team,
  WriteBundleVersion,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { bundleFiles, bundles, bundleVersions, teamBundles } from "../db/schema.ts";
import { conflict, forbidden, HttpError, notFound, now, pathTeamOf, readBody, readExactBody, validate } from "../http.ts";
import { requireTeamRow } from "./teams.ts";

// The instructions of the runs (ADR 0034). A person writes a bundle through the web app, bundle:seed or
// bundle:import. The runner client and the MCP tools of a run have only the reads, so a run cannot write a bundle or
// set the bundle of a team. A bundle can be the bundle of more than one team, so only the global token writes a
// bundle: a team token gets 403 (onlyGlobal).

const tooLarge = (error: string) => new HttpError(413, { error });

const onlyGlobal = (c: Context) => {
  if (c.get("tokenTeam")) throw forbidden("only the global token writes bundles");
};

// The JSON of a write can be longer than the text of its version. An escape takes at most 6 bytes for 1 byte of
// text (\u0001) or for 1 character of a path, and each file adds its keys. So a write of a version at its limits
// fits in this size. Above this size, the api does not read the body, and gives 413.
export const WRITE_BODY_MAX_BYTES = 6 * BUNDLE_VERSION_MAX_BYTES + BUNDLE_FILES_MAX * (6 * BUNDLE_PATH_MAX + 64) + 1024;

// The rows of one insert of files. Postgres takes at most 65535 parameters in one statement.
const FILE_ROWS_PER_INSERT = 1000;

const summary = {
  id: bundleVersions.id,
  bundle: bundleVersions.bundle,
  number: bundleVersions.number,
  note: bundleVersions.note,
  createdAt: bundleVersions.createdAt,
};

async function requireBundle(store: Reader, name: string): Promise<string> {
  const row = await first(store.select({ name: bundles.name }).from(bundles).where(eq(bundles.name, name)).limit(1));
  if (!row) throw notFound("bundle");
  return row.name;
}

// The newest version of the bundle, or undefined for a bundle with no version.
const currentVersion = (store: Reader, name: string): Promise<BundleVersionSummary | undefined> =>
  first(store.select(summary).from(bundleVersions).where(eq(bundleVersions.bundle, name)).orderBy(desc(bundleVersions.number)).limit(1));

// The files of the version, in path order.
const versionFiles = (store: Reader, versionId: string): Promise<BundleFile[]> =>
  store
    .select({ path: bundleFiles.path, content: bundleFiles.content, executable: bundleFiles.executable })
    .from(bundleFiles)
    .where(eq(bundleFiles.versionId, versionId))
    .orderBy(asc(bundleFiles.path));

async function withFiles(store: Reader, version: BundleVersionSummary): Promise<BundleVersion> {
  return { ...version, files: await versionFiles(store, version.id) };
}

// The bundles with these names, in the order of the names, each with its current version, the count of its files, the
// names of its skills, and its teams.
async function toBundles(store: Reader, names: string[]): Promise<Bundle[]> {
  if (names.length === 0) return [];
  // DISTINCT ON keeps one row for each bundle: the version with the highest number.
  const currents = await store
    .selectDistinctOn([bundleVersions.bundle], summary)
    .from(bundleVersions)
    .where(inArray(bundleVersions.bundle, names))
    .orderBy(bundleVersions.bundle, desc(bundleVersions.number));
  const counts = currents.length
    ? await store
        .select({ versionId: bundleFiles.versionId, files: count() })
        .from(bundleFiles)
        .where(inArray(bundleFiles.versionId, currents.map((v) => v.id)))
        .groupBy(bundleFiles.versionId)
    : [];
  // The LIKE reads only the paths that can be a skill. bundleSkills keeps the ones one directory under docs/skills/.
  const skillPaths = currents.length
    ? await store
        .select({ versionId: bundleFiles.versionId, path: bundleFiles.path })
        .from(bundleFiles)
        .where(and(inArray(bundleFiles.versionId, currents.map((v) => v.id)), like(bundleFiles.path, "docs/skills/%/SKILL.md")))
        .orderBy(asc(bundleFiles.path))
    : [];
  const teams = await store
    .select({ team: teamBundles.team, bundle: teamBundles.bundle })
    .from(teamBundles)
    .where(inArray(teamBundles.bundle, names))
    .orderBy(asc(teamBundles.team));
  return names.map((name) => {
    const current = currents.find((v) => v.bundle === name) ?? null;
    return {
      name,
      current,
      files: counts.find((c) => c.versionId === current?.id)?.files ?? 0,
      skills: bundleSkills(skillPaths.filter((p) => p.versionId === current?.id).map((p) => p.path)),
      teams: teams.filter((t) => t.bundle === name).map((t) => t.team),
    };
  });
}

async function toBundle(store: Reader, name: string): Promise<Bundle> {
  return (await toBundles(store, [name]))[0]!;
}

// 413 when the content of a file, or the version, is above its limit, in UTF-8 bytes. The version counts the
// contents of its files and its note. The schema limits the length of a path (BUNDLE_PATH_MAX).
function requireSize({ files, note }: WriteBundleVersion): void {
  let total = Buffer.byteLength(note, "utf8");
  for (const file of files) {
    const bytes = Buffer.byteLength(file.content, "utf8");
    if (bytes > BUNDLE_FILE_MAX_BYTES) throw tooLarge(`the file ${file.path} has ${bytes} bytes; the limit is ${BUNDLE_FILE_MAX_BYTES}`);
    total += bytes;
  }
  if (total > BUNDLE_VERSION_MAX_BYTES) {
    throw tooLarge(`the contents and the note have ${total} bytes; the limit of a version is ${BUNDLE_VERSION_MAX_BYTES}`);
  }
}

// 400 when the handoff files of the version fail the checks (ADR 0031, ADR 0034): a block that the shape table names is
// missing, a block has an unknown placeholder, the table names an unknown predicate or shape, a list of rules has no
// default last rule, a review loads a skill that the version does not have, a rule gives a shape that the contract
// refuses or a reason whose predicates do not hold, or a block calls a skill that a review of the block does not load.
// One bad edit would break each handoff run that loads the version. A version with no handoff files passes.
function requireHandoff({ files }: WriteBundleVersion): void {
  const checked = checkHandoffFiles(files);
  if (checked && "errors" in checked) throw new HttpError(400, { error: `the handoff files fail the checks: ${checked.errors.join("; ")}` });
}

const byPath = (a: BundleFile, b: BundleFile) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

// True when the two sets of files have the same paths, contents and executable flags.
function sameFiles(a: BundleFile[], b: BundleFile[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort(byPath);
  const right = [...b].sort(byPath);
  return left.every((f, i) => f.path === right[i]!.path && f.content === right[i]!.content && f.executable === right[i]!.executable);
}

// A new version with exactly the files of the input. 404 when the bundle does not exist. 409 when base is not the
// number of the current version, or the files are equal to the files of the current version. The write lock
// (ADR 0014) runs two writes one after the other, so the second gets 409 on its base. The unique index on bundle
// and number is a second protection.
export async function writeBundleVersion(tx: Store, name: string, input: WriteBundleVersion): Promise<BundleVersion> {
  await requireBundle(tx, name);
  const current = await currentVersion(tx, name);
  const base = input.base ?? null;
  if (base !== (current?.number ?? null)) {
    throw conflict(current ? `the current version of bundle ${name} is ${current.number}` : `bundle ${name} has no version`);
  }
  if (current && sameFiles(input.files, await versionFiles(tx, current.id))) {
    throw conflict(`the files are equal to the files of version ${current.number} of bundle ${name}`);
  }
  const version: BundleVersionSummary = { id: randomUUID(), bundle: name, number: (current?.number ?? 0) + 1, note: input.note, createdAt: now() };
  await tx.insert(bundleVersions).values(version);
  const files = [...input.files].sort(byPath);
  for (let i = 0; i < files.length; i += FILE_ROWS_PER_INSERT) {
    await tx.insert(bundleFiles).values(files.slice(i, i + FILE_ROWS_PER_INSERT).map((f) => ({ versionId: version.id, ...f })));
  }
  return { ...version, files };
}

// A bundle with no version. 409 when the name exists.
export async function createBundle(tx: Store, name: string): Promise<Bundle> {
  const exists = await first(tx.select({ name: bundles.name }).from(bundles).where(eq(bundles.name, name)).limit(1));
  if (exists) throw conflict(`bundle ${name} exists`);
  await tx.insert(bundles).values({ name, createdAt: now() });
  return toBundle(tx, name);
}

// The team moves to the bundle. 404 when the bundle does not exist.
export async function setTeamBundle(tx: Store, team: Team, name: string): Promise<Bundle> {
  await requireBundle(tx, name);
  await tx.insert(teamBundles).values({ team, bundle: name }).onConflictDoUpdate({ target: teamBundles.team, set: { bundle: name } });
  return toBundle(tx, name);
}

// The version of the bundle with this number. 404 when the bundle or the version does not exist, also for a number
// above INT4_MAX: the column is an integer.
async function requireVersion(store: Reader, name: string, param: string): Promise<BundleVersion> {
  await requireBundle(store, name);
  const number = /^[1-9]\d{0,9}$/.test(param) ? Number(param) : NaN;
  const row = Number.isSafeInteger(number) && number <= INT4_MAX
    ? await first(store.select(summary).from(bundleVersions).where(and(eq(bundleVersions.bundle, name), eq(bundleVersions.number, number))).limit(1))
    : undefined;
  if (!row) throw notFound("bundle version");
  return withFiles(store, row);
}

export function bundleRoutes(db: Api) {
  return new Hono()
    // In the order of their create.
    .get("/", async (c) => {
      const rows = await db.select({ name: bundles.name }).from(bundles).orderBy(asc(bundles.seq));
      return c.json((await toBundles(db, rows.map((r) => r.name))) satisfies Bundle[]);
    })
    .post("/", async (c) => {
      onlyGlobal(c);
      const { name } = await readBody(c, CreateBundle);
      return c.json((await db.write((tx) => createBundle(tx, name))) satisfies Bundle, 201);
    })
    // Newest first.
    .get("/:name/versions", async (c) => {
      const name = await requireBundle(db, c.req.param("name"));
      const rows = await db.select(summary).from(bundleVersions).where(eq(bundleVersions.bundle, name)).orderBy(desc(bundleVersions.number));
      return c.json(rows satisfies BundleVersionSummary[]);
    })
    .get("/:name/versions/:number", async (c) =>
      c.json((await requireVersion(db, c.req.param("name"), c.req.param("number"))) satisfies BundleVersion),
    )
    .post(
      "/:name/versions",
      async (c, next) => {
        onlyGlobal(c);
        await next();
      },
      bodyLimit({
        maxSize: WRITE_BODY_MAX_BYTES,
        onError: () => {
          throw tooLarge(`the body is above ${WRITE_BODY_MAX_BYTES} bytes`);
        },
      }),
      async (c) => {
        const input = await readExactBody(c, WriteBundleVersion);
        requireSize(input);
        requireHandoff(input);
        const version = await db.write((tx) => writeBundleVersion(tx, c.req.param("name"), input));
        return c.json(version satisfies BundleVersion, 201);
      },
    );
}

export function teamRoutes(db: Api) {
  return new Hono()
    // The current version of the bundle of the team. 404 when the team has no bundle, or its bundle has no version.
    .get("/:team/bundle", async (c) => {
      const team = pathTeamOf(c);
      const row = await first(db.select({ bundle: teamBundles.bundle }).from(teamBundles).where(eq(teamBundles.team, team)).limit(1));
      if (!row) throw notFound("bundle of the team");
      const current = await currentVersion(db, row.bundle);
      if (!current) throw notFound("version of the bundle of the team");
      return c.json((await withFiles(db, current)) satisfies BundleVersion);
    })
    .put("/:team/bundle", async (c) => {
      const team = pathTeamOf(c);
      const { bundle } = await readBody(c, SetTeamBundle);
      const set = await db.write(async (tx) => {
        await requireTeamRow(tx, team);
        return setTeamBundle(tx, team, bundle);
      });
      return c.json(set satisfies Bundle);
    });
}

// The version with this id, or undefined.
export const findBundleVersion = (store: Reader, id: string) =>
  first(store.select({ id: bundleVersions.id }).from(bundleVersions).where(eq(bundleVersions.id, id)).limit(1));
