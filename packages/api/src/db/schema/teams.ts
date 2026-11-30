import { integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import type { Team, TeamSettings } from "@watchtower/contract";
import { timestamptz, seq } from "./columns.ts";

// The teams of the api (ADR 0033): one row for each team. A person makes it (POST /teams), and the delete of the team
// removes it. A write of a token, a settings version, a bundle, a runner report or a lease of a team with no row gets
// 400 (requireTeamRow).
export const teams = pgTable("teams", {
  team: text("team").$type<Team>().primaryKey(),
  createdAt: timestamptz("created_at").notNull(),
});

// The runner settings of each team (ADR 0036). Each write makes a new version, and a version does not change: the
// api has no update and no delete of one version. The delete of a team removes all its versions. number: 1 for the
// first version of the team, then the highest number + 1.
export const teamSettingsVersions = pgTable(
  "team_settings_versions",
  {
    id: text("id").primaryKey(),
    team: text("team").$type<Team>().notNull(),
    number: integer("number").notNull(),
    note: text("note").notNull(),
    settings: jsonb("settings").$type<TeamSettings>().notNull(),
    createdAt: timestamptz("created_at").notNull(),
  },
  (t) => [uniqueIndex("team_settings_versions_team_number_unique").on(t.team, t.number)],
);

// The team tokens: a token of a team acts only for its team. The store keeps only the sha256 of the whole
// token (tokenHash, hex), never the token. revokedAt: a revoked token gets 401.
export const teamTokens = pgTable("team_tokens", {
  seq,
  id: text("id").primaryKey(),
  team: text("team").$type<Team>().notNull(),
  // The repo of a token from before the team-only tokens. Null for a token of the team only.
  repo: text("repo"),
  tokenHash: text("token_hash").notNull().unique("team_tokens_token_hash_unique"),
  createdAt: timestamptz("created_at").notNull(),
  revokedAt: timestamptz("revoked_at"),
});
