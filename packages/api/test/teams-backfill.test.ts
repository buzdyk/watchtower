import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { migrationsFolder } from "../src/db/index.ts";
import { migrate, readMigrations } from "../src/db/migrate.ts";
import { pgliteDb } from "./pglite.ts";

// The backfill of the migration 20261130083649_teams (WT-1150). A later PR removes this test (docs/migrations.md).
const MIGRATION = "20261130083649_teams";

const dirs: string[] = [];
const clients: PGlite[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

// A copy of the migrations folder with the migrations before (or up to, with upTo) the teams migration.
function folder(upTo: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "watchtower-teams-backfill-"));
  dirs.push(dir);
  for (const { name } of readMigrations(migrationsFolder)) {
    if (upTo ? name <= MIGRATION : name < MIGRATION) cpSync(join(migrationsFolder, `${name}.sql`), join(dir, `${name}.sql`));
  }
  return dir;
}

describe(`migration ${MIGRATION}`, { timeout: 60_000 }, () => {
  it("makes a row for WT and for each team of a runner report, a token that is not revoked, a settings version and a bundle", async () => {
    const client = new PGlite();
    clients.push(client);
    const db = pgliteDb(client);
    await migrate(db, folder(false), () => {});
    const at = "2026-11-30T00:00:00.000Z";
    await db.execute(sql`INSERT INTO runner_report (team, reported_at) VALUES ('RA', ${at})`);
    // A row of only a lease, with no report.
    await db.execute(sql`INSERT INTO runner_report (team, lease_runner, lease_pid, lease_expires_at) VALUES ('RB', 'r', 1, ${at})`);
    await db.execute(sql`INSERT INTO team_tokens (id, team, token_hash, created_at) VALUES ('t1', 'TA', 'h1', ${at})`);
    // A team with only revoked tokens gets no row.
    await db.execute(sql`INSERT INTO team_tokens (id, team, token_hash, created_at, revoked_at) VALUES ('t2', 'TR', 'h2', ${at}, ${at})`);
    await db.execute(sql`INSERT INTO team_settings_versions (id, team, number, note, settings, created_at) VALUES ('s1', 'SA', 1, '', '{}', ${at})`);
    await db.execute(sql`INSERT INTO bundles (name, created_at) VALUES ('light', ${at})`);
    await db.execute(sql`INSERT INTO team_bundles (team, bundle) VALUES ('BA', 'light')`);
    // A team in more than one table gets one row.
    await db.execute(sql`INSERT INTO team_tokens (id, team, token_hash, created_at) VALUES ('t3', 'RA', 'h3', ${at})`);
    await migrate(db, folder(true), () => {});
    const { rows } = (await db.execute(sql`SELECT team FROM teams ORDER BY team`)) as { rows: { team: string }[] };
    // The seed of the baseline gives WT a settings version and the bundle wt, so WT is in both lists.
    expect(rows.map((r) => r.team)).toEqual(["BA", "RA", "RB", "SA", "TA", "WT"]);
  });
});
