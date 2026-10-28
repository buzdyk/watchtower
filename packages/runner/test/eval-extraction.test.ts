import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { ApiRequestError, type Client } from "@watchtower/contract";
import { judge, labelOf, readCases } from "../eval/extraction/cases.ts";
import { branchFilesAt, parentIssue, storedExtractions } from "../eval/extraction/run.ts";
import { extraction } from "./fakes.ts";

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
});

describe("the planted cases", () => {
  it("parse, and have cases for fix, scope and dev", () => {
    const cases = readCases(fileURLToPath(new URL("../eval/extraction/planted.jsonl", import.meta.url)));
    expect(new Set(cases.map((c) => c.label))).toEqual(new Set(["fix", "scope", "dev"]));
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    expect(cases.every((c) => c.source === "planted")).toBe(true);
  });
});

describe("the decision rule of WT-22", () => {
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

  it("parse from an api that does not send hint, such as an api before WT-440", async () => {
    const { hint: _, ...older } = extraction({ status: "dropped" });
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

  it("stop the export on an error of the api", async () => {
    await expect(storedExtractions(api(500, { error: "boom" }))).rejects.toThrow("boom");
  });
});
