import { boolean, index, integer, pgTable, primaryKey, text, unique } from "drizzle-orm/pg-core";
import type { Team } from "@watchtower/contract";
import { timestamptz, seq } from "./columns.ts";

// The instructions of the runs (ADR 0034). A bundle is a named set of files. Each write makes a new version, and
// a version does not change: the api has no update and no delete of a version or of its files.
export const bundles = pgTable("bundles", {
  seq,
  name: text("name").primaryKey(),
  createdAt: timestamptz("created_at").notNull(),
});

// number: 1 for the first version of the bundle, then the highest number + 1.
export const bundleVersions = pgTable(
  "bundle_versions",
  {
    seq,
    id: text("id").primaryKey(),
    bundle: text("bundle")
      .notNull()
      .references(() => bundles.name),
    number: integer("number").notNull(),
    note: text("note").notNull(),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [unique("bundle_versions_bundle_number_unique").on(t.bundle, t.number)],
);

export const bundleFiles = pgTable(
  "bundle_files",
  {
    versionId: text("version_id")
      .notNull()
      .references(() => bundleVersions.id),
    path: text("path").notNull(),
    content: text("content").notNull(),
    executable: boolean("executable").notNull(),
  },
  (t) => [primaryKey({ columns: [t.versionId, t.path] })],
);

// The bundle of each team. A team has at most one bundle; a bundle can be the bundle of many teams.
export const teamBundles = pgTable(
  "team_bundles",
  {
    team: text("team").$type<Team>().primaryKey(),
    bundle: text("bundle")
      .notNull()
      .references(() => bundles.name),
  },
  (t) => [index("team_bundles_bundle_idx").on(t.bundle)],
);
