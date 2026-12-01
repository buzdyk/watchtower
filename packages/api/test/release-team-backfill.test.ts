import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { migrationsFolder } from "../src/db/index.ts";
import { migrate, readMigrations } from "../src/db/migrate.ts";
import { pgliteDb } from "./pglite.ts";

// The backfill of the migration 20261201064205_release_team (WT-1170). A later PR removes this test (docs/migrations.md).
const MIGRATION = "20261201064205_release_team";

const dirs: string[] = [];
const clients: PGlite[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

// A copy of the migrations folder with the migrations before (or up to, with upTo) the release_team migration.
function folder(upTo: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "watchtower-release-team-backfill-"));
  dirs.push(dir);
  for (const { name } of readMigrations(migrationsFolder)) {
    if (upTo ? name <= MIGRATION : name < MIGRATION) cpSync(join(migrationsFolder, `${name}.sql`), join(dir, `${name}.sql`));
  }
  return dir;
}

const AT = "2026-12-01T00:00:00.000Z";

describe(`migration ${MIGRATION}`, { timeout: 60_000 }, () => {
  it("gives each release the team WT and keeps its number and tag, and the number is unique only in each team", async () => {
    const client = new PGlite();
    clients.push(client);
    const db = pgliteDb(client);
    await migrate(db, folder(false), () => {});
    await db.execute(sql`INSERT INTO watches (id, issue, team, created_at) VALUES ('w1', NULL, 'WT', ${AT})`);
    for (const id of ["o1", "o2", "o3"]) {
      await db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, ops_action, prompt, status, created_at, updated_at, status_at) VALUES (${id}, 'w1', NULL, 'ops', 'release', '', 'done', ${AT}, ${AT}, ${AT})`,
      );
    }
    await db.execute(sql`INSERT INTO releases (id, run_id, status, prs, started_at, number, tag) VALUES ('r1', 'o1', 'done', '[]', ${AT}, 1, 'release-1')`);
    await db.execute(sql`INSERT INTO releases (id, run_id, status, prs, started_at, number) VALUES ('r2', 'o2', 'done', '[]', ${AT}, 2)`);
    await db.execute(sql`INSERT INTO releases (id, run_id, status, prs, started_at) VALUES ('r3', 'o3', 'failed', '[]', ${AT})`);
    await migrate(db, folder(true), () => {});
    const { rows } = (await db.execute(sql`SELECT id, team, number, tag FROM releases ORDER BY id`)) as {
      rows: { id: string; team: string; number: number | null; tag: string | null }[];
    };
    expect(rows).toEqual([
      { id: "r1", team: "WT", number: 1, tag: "release-1" },
      { id: "r2", team: "WT", number: 2, tag: null },
      { id: "r3", team: "WT", number: null, tag: null },
    ]);
    // A second number 1 of WT breaks the index, and number 1 of another team does not.
    await db.execute(sql`INSERT INTO watches (id, issue, team, created_at) VALUES ('w2', NULL, 'NS', ${AT})`);
    for (const id of ["o4", "o5"]) {
      await db.execute(
        sql`INSERT INTO runs (id, watch_id, issue, kind, ops_action, prompt, status, created_at, updated_at, status_at) VALUES (${id}, 'w2', NULL, 'ops', 'release', '', 'done', ${AT}, ${AT}, ${AT})`,
      );
    }
    await expect(
      db.execute(sql`INSERT INTO releases (id, run_id, team, status, prs, started_at, number) VALUES ('r4', 'o4', 'WT', 'done', '[]', ${AT}, 1)`),
    ).rejects.toThrow();
    await db.execute(sql`INSERT INTO releases (id, run_id, team, status, prs, started_at, number) VALUES ('r5', 'o5', 'NS', 'done', '[]', ${AT}, 1)`);
    const { rows: ns } = (await db.execute(sql`SELECT id FROM releases WHERE team = 'NS'`)) as { rows: { id: string }[] };
    expect(ns).toEqual([{ id: "r5" }]);
  });
});
