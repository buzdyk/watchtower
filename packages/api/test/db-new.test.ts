import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { migrationName } from "../src/db/new.ts";

const api = fileURLToPath(new URL("..", import.meta.url));
const tsx = join(api, "node_modules", ".bin", "tsx");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A copy of src/db in a folder whose path has a space, next to an empty migrations folder: new.ts writes to
// ../../migrations of its own file. The folder is in this package, so the imports of the copy resolve.
function copy(): { script: string; migrations: string } {
  const dir = mkdtempSync(join(api, "test", ".db new-"));
  dirs.push(dir);
  mkdirSync(join(dir, "src", "db"), { recursive: true });
  for (const f of readdirSync(join(api, "src", "db"))) writeFileSync(join(dir, "src", "db", f), readFileSync(join(api, "src", "db", f)));
  mkdirSync(join(dir, "migrations"));
  return { script: join(dir, "src", "db", "new.ts"), migrations: join(dir, "migrations") };
}

const run = (script: string, slug: string) => spawnSync(tsx, [script, slug], { encoding: "utf8" });

// Each test starts tsx: some seconds on a loaded machine.
describe("db:new", { timeout: 60_000 }, () => {
  it("writes one empty migration and prints its path, also from a path with a space", () => {
    const { script, migrations } = copy();
    const result = run(script, "watch_flags");
    expect(result.status).toBe(0);
    const files = readdirSync(migrations);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d{14}_watch_flags\.sql$/);
    expect(result.stdout.trim()).toBe(join(migrations, files[0]!));
    expect(readFileSync(join(migrations, files[0]!), "utf8")).toBe("");
  });

  it("exits with an error and keeps the file when the file exists", () => {
    const { script, migrations } = copy();
    // A file for each second of the next minute, so the name of the run is taken.
    const start = Date.now() - 1000;
    for (let s = 0; s < 60; s++) writeFileSync(join(migrations, `${migrationName("taken", new Date(start + s * 1000))}.sql`), "SELECT 1;");
    const result = run(script, "taken");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/EEXIST/);
    expect(readdirSync(migrations)).toHaveLength(60);
    for (const f of readdirSync(migrations)) expect(readFileSync(join(migrations, f), "utf8")).toBe("SELECT 1;");
  });
});
