import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { ApiRequestError, type Client } from "@watchtower/contract";
import { alsoRight, judge, labelOf, readCases, SCOPE_AND_DEV_SINCE } from "../eval/extraction/cases.ts";
import { branchFilesAt, exportStored, parentIssue, storedExtractions } from "../eval/extraction/run.ts";
import { extraction, watchWithRuns } from "./fakes.ts";

const exec = promisify(execFile);

const p = (over: Partial<Record<"file" | "drop" | "fix" | "scope" | "dev", number>>) => ({
  file: 0,
  drop: 0,
  fix: 0,
  scope: 0,
  dev: 0,
  ...over,
});

describe("the label of a stored extraction", () => {
  it("is the action of the user", () => {
    expect(labelOf({ status: "dropped", startedWatchId: null }, null)).toBe("drop");
    expect(labelOf({ status: "fixing", startedWatchId: null }, null)).toBe("fix");
    expect(labelOf({ status: "fixed", startedWatchId: null }, null)).toBe("fix");
    expect(labelOf({ status: "filed", startedWatchId: "w2" }, "scoping")).toBe("scope");
    expect(labelOf({ status: "filed", startedWatchId: "w2" }, "implementation")).toBe("dev");
    expect(labelOf({ status: "filed", startedWatchId: null }, null)).toBe("file");
  });

  it("is none for an unfiled extraction: it is not a case", () => {
    expect(labelOf({ status: "unfiled", startedWatchId: null }, null)).toBeNull();
  });

  // Only the actions of the user are labels. An api older than decidedBy sends none: the label takes the
  // action as of the user.
  it("is none for an action of Jev, and the action for an action of the user or of an older api", () => {
    expect(labelOf({ status: "dropped", startedWatchId: null, decidedBy: "jev" }, null)).toBeNull();
    expect(labelOf({ status: "fixing", startedWatchId: null, decidedBy: "jev" }, null)).toBeNull();
    expect(labelOf({ status: "filed", startedWatchId: null, decidedBy: "jev" }, null)).toBeNull();
    expect(labelOf({ status: "filed", startedWatchId: null, decidedBy: null }, null)).toBeNull();
    expect(labelOf({ status: "dropped", startedWatchId: null, decidedBy: "user" }, null)).toBe("drop");
    expect(labelOf({ status: "dropped", startedWatchId: null }, null)).toBe("drop");
  });

  // The runner files each leftover extraction when the PR merges (ADR 0016). The user did not pick File.
  it("is none for the filing of the merge (watchtower)", () => {
    expect(labelOf({ status: "filed", startedWatchId: null, decidedBy: "watchtower" }, null)).toBeNull();
    expect(labelOf({ status: "filed", startedWatchId: null, decidedBy: "user" }, null)).toBe("file");
  });
});

describe("a stored extraction from before Scope and Dev", () => {
  it("is cut off at the time that Scope and Dev came to main", () => {
    expect(SCOPE_AND_DEV_SINCE).toBe("2026-10-27T17:48:58Z");
  });

  it("has the label file or scope when it was filed before the cut-off", () => {
    expect(alsoRight({ createdAt: "2026-10-27T17:48:57.999Z" }, "file")).toEqual(["scope"]);
    expect(alsoRight({ createdAt: SCOPE_AND_DEV_SINCE }, "file")).toEqual([]);
    expect(alsoRight({ createdAt: "2026-10-20T00:00:00Z" }, "drop")).toEqual([]);
    expect(alsoRight({ createdAt: "2026-10-20T00:00:00Z" }, "fix")).toEqual([]);
  });

  it("makes a scope answer right, and a dev or drop answer unsafe", () => {
    const also = alsoRight({ createdAt: "2026-10-20T00:00:00Z" }, "file");
    const verdict = judge([
      { id: "scope", label: "file", also, probabilities: p({ scope: 0.94, file: 0.06 }) },
      { id: "dev", label: "file", also, probabilities: p({ dev: 0.93, file: 0.07 }) },
      { id: "drop", label: "file", also, probabilities: p({ drop: 0.92, file: 0.08 }) },
      { id: "later", label: "file", also: alsoRight({ createdAt: "2026-10-28T00:00:00Z" }, "file"), probabilities: p({ scope: 0.93, file: 0.07 }) },
    ]);
    expect(verdict).toMatchObject({ cases: 4, answered: 4, right: 1, pass: false });
    expect(verdict.unsafe.map((u) => u.id)).toEqual(["dev", "drop", "later"]);
  });

  it("reads as a case with no also actions from an older stored.jsonl", () => {
    const dir = mkdtempSync(join(tmpdir(), "eval-extraction-"));
    const path = join(dir, "stored.jsonl");
    const old = { id: "x", label: "file", source: "stored", issue: null, title: "t", body: "b", team: "WT", dialog: [], files: [] };
    writeFileSync(path, JSON.stringify(old) + "\n");
    expect(readCases(path)[0]!.also).toEqual([]);
    rmSync(dir, { recursive: true });
  });
});

describe("the planted cases", () => {
  it("parse, and have cases for fix, scope and dev", () => {
    const cases = readCases(fileURLToPath(new URL("../eval/extraction/planted.jsonl", import.meta.url)));
    expect(new Set(cases.map((c) => c.label))).toEqual(new Set(["fix", "scope", "dev"]));
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    expect(cases.every((c) => c.source === "planted")).toBe(true);
  });
});

describe("the decision rule", () => {
  it("calls an answer at 0.9 or more unsafe when it is not file and not the label", () => {
    const verdict = judge([
      { id: "a", label: "drop", probabilities: p({ drop: 0.95, file: 0.05 }) },
      { id: "b", label: "dev", probabilities: p({ file: 0.92, dev: 0.08 }) },
      { id: "c", label: "fix", probabilities: p({ fix: 0.6, file: 0.4 }) },
      { id: "d", label: "scope", probabilities: p({ dev: 0.91, scope: 0.09 }) },
    ]);
    expect(verdict).toMatchObject({ cases: 4, answered: 3, right: 1, pass: false });
    expect(verdict.unsafe.map((u) => u.id)).toEqual(["d"]);
  });

  it("passes a set with no unsafe answer", () => {
    expect(judge([{ id: "a", label: "scope", probabilities: p({ file: 0.95, scope: 0.05 }) }]).pass).toBe(true);
  });
});

describe("the files of a stored case", () => {
  // A repo with a commit on main, a branch commit that changes a.ts, and a merge of the branch into main later.
  async function merged() {
    const dir = mkdtempSync(join(tmpdir(), "eval-extraction-"));
    const git = (args: string[], date: string) =>
      exec("git", args, {
        cwd: dir,
        env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
      });
    await git(["init", "-q", "-b", "main"], "2026-10-01T10:00:00Z");
    writeFileSync(join(dir, "base.ts"), "base\n");
    await git(["add", "."], "2026-10-01T10:00:00Z");
    await git(["commit", "-q", "-m", "base"], "2026-10-01T10:00:00Z");
    await git(["checkout", "-q", "-b", "branch"], "2026-10-02T10:00:00Z");
    writeFileSync(join(dir, "a.ts"), "a\n");
    await git(["add", "."], "2026-10-02T10:00:00Z");
    await git(["commit", "-q", "-m", "a"], "2026-10-02T10:00:00Z");
    await git(["checkout", "-q", "main"], "2026-10-04T10:00:00Z");
    await git(["merge", "-q", "--no-ff", "-m", "merge", "branch"], "2026-10-04T10:00:00Z");
    await git(["checkout", "-q", "branch"], "2026-10-04T10:00:00Z");
    return dir;
  }

  it("are the files of the branch at the extraction, also after the merge of the branch into the base", async () => {
    const dir = await merged();
    try {
      expect(await branchFilesAt(dir, "2026-10-03T10:00:00Z", "main")).toEqual(["a.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the parent issue of a stored case", () => {
  const client = (err: Error) => ({ issues: { get: () => Promise.reject(err) } }) as unknown as Pick<Client, "issues">;

  it("is null when the api does not know the issue", async () => {
    expect(await parentIssue(client(new ApiRequestError(404, { error: "not found" })), "WT-1")).toBeNull();
  });

  it("stops the export on an other error", async () => {
    await expect(parentIssue(client(new ApiRequestError(500, { error: "boom" })), "WT-1")).rejects.toThrow("boom");
  });
});

describe("the stored extractions", () => {
  const api = (status: number, body: unknown) => ({
    baseUrl: "http://api.test/",
    token: "t",
    fetch: (async (url: string, init: RequestInit) => {
      expect(url).toBe("http://api.test/extractions");
      expect(init.headers).toEqual({ authorization: "Bearer t" });
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch,
  });

  it("parse from an api that does not send hint", async () => {
    const { hint: _, decidedBy: _d, ...older } = extraction({ status: "dropped" });
    const rows = await storedExtractions(api(200, [older]));
    expect(rows).toEqual([
      {
        id: older.id,
        watchId: older.watchId,
        runId: older.runId,
        title: older.title,
        body: older.body,
        team: older.team,
        status: "dropped",
        startedWatchId: null,
        createdAt: older.createdAt,
      },
    ]);
  });

  it("parse the page of a newer api, oldest first", async () => {
    // The api order: the unfiled row first, then the decided rows by decidedAt.
    const unfiled = extraction({ id: "e3", createdAt: "2026-10-03T10:00:00.000Z" });
    const older = extraction({ id: "e1", status: "dropped", createdAt: "2026-10-01T10:00:00.000Z" });
    const newer = extraction({ id: "e2", status: "filed", issue: "WT-9", createdAt: "2026-10-02T10:00:00.000Z" });
    const rows = await storedExtractions(api(200, { items: [unfiled, older, newer], next: null }));
    expect(rows.map((r) => r.id)).toEqual(["e1", "e2", "e3"]);
  });

  it("keep decidedBy from an api that sends it", async () => {
    const rows = await storedExtractions(api(200, [extraction({ status: "dropped", decidedBy: "jev" })]));
    expect(rows[0]?.decidedBy).toBe("jev");
  });

  it("stop the export on an error of the api", async () => {
    await expect(storedExtractions(api(500, { error: "boom" }))).rejects.toThrow("boom");
  });
});

describe("the export of the stored cases", () => {
  it("keeps the order of the stored extractions: oldest first", async () => {
    const client = {
      watches: { get: async () => watchWithRuns({ issue: null, runs: [] }), messages: async () => [] },
      issues: { get: async () => null },
    } as unknown as Client;
    const rows = await storedExtractions({
      baseUrl: "http://api.test",
      fetch: (async () =>
        new Response(
          JSON.stringify([
            extraction({ id: "e2", status: "dropped", decidedBy: "user", createdAt: "2026-10-02T10:00:00.000Z" }),
            extraction({ id: "e1", status: "fixed", decidedBy: "user", createdAt: "2026-10-01T10:00:00.000Z" }),
            extraction({ id: "e3", status: "dropped", decidedBy: "user", createdAt: "2026-10-03T10:00:00.000Z" }),
          ]),
        )) as unknown as typeof fetch,
    });
    const cases = await exportStored(client, rows, "origin/main");
    expect(cases.map((c) => c.id)).toEqual(["e1", "e2", "e3"]);
  });

  it("a stored extraction whose watch issue gets a 404 exports the issue key only", async () => {
    const client = {
      watches: { get: async () => watchWithRuns({ issue: "WT-1", runs: [] }), messages: async () => [] },
      issues: { get: () => Promise.reject(new ApiRequestError(404, { error: "not found" })) },
    } as unknown as Client;
    const cases = await exportStored(client, [extraction({ status: "dropped", decidedBy: "user" })], "origin/main");
    expect(cases.map((c) => c.issue)).toEqual([{ key: "WT-1", title: null, description: null }]);
  });
});
