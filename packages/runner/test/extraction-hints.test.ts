import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXTRACTION_QUESTION, type PendingExtractionHint } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBranchFiles } from "../src/branch-files.ts";
import { createHints } from "../src/hints.ts";
import {
  branchFilesText,
  createJev,
  dialogText,
  EXTRACTION_HINT_QUESTION,
  type ExtractionInput,
  JevError,
  type JevPort,
  parentIssueText,
} from "../src/jev.ts";
import extraction from "../src/jev-extraction.json" with { type: "json" };
import { createRunner } from "../src/runner.ts";
import { fakeClient, fakeGitHub, fakeLinear, fakeWorktrees, TEST_LEASE, memoryBundleFs, fakeProcesses } from "./fakes.ts";

const MODEL = "jev-latest@1.14.0";
const probabilities = { file: 0.05, drop: 0.02, fix: 0.91, scope: 0.01, dev: 0.01 };

const input = (over: Partial<ExtractionInput> = {}): ExtractionInput => ({
  issue: { key: "WT-440", title: "Jev hint on each extraction", description: "Jev reads each extraction." },
  title: "Fix the stale comment",
  body: "The comment of check() names the old flag.",
  team: "WT",
  dialog: [
    { author: "user", text: "Add the hints." },
    { author: "agent", text: "I add them." },
  ],
  files: ["packages/runner/src/hints.ts"],
  ...over,
});

const pending = (over: Partial<PendingExtractionHint> = {}): PendingExtractionHint => {
  const { files: _f, ...text } = input();
  return { extractionId: "e1", ...text, worktree: "/wt/wt-440", ...over };
};

// A Jev response, as the live API sends it.
const jevResponse = (p: Record<string, number> = probabilities, model = "jev-1.14.0") => ({
  model,
  answers: { action: { type: "choice", choice: "fix", confidence: 0.91, probabilities: p } },
  usage: { input_tokens: 900, output_tokens: 40 },
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch = (respond: () => Response) => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => respond());

describe("jev-extraction.json", () => {
  it("is the extraction@v1 question of the contract: one choice over the five actions, file as the safe answer", () => {
    expect(EXTRACTION_HINT_QUESTION).toBe("extraction@v1");
    expect(EXTRACTION_HINT_QUESTION).toBe(EXTRACTION_QUESTION);
    expect(extraction.key).toBe("action");
    expect(extraction.questions.action.type).toBe("choice");
    expect(Object.keys(extraction.questions.action.criteria)).toEqual(["file", "drop", "fix", "scope", "dev"]);
    expect(extraction.safe).toEqual(["file"]);
  });
});

describe("jev extraction", () => {
  it("asks the extraction question over the context, the parent issue, the extraction, the dialog and the branch files", async () => {
    const fetch = fakeFetch(() => json(jevResponse()));
    const jev = createJev("secret", { env: {}, fetch });

    expect(await jev.extraction(input())).toEqual({ model: MODEL, probabilities });
    const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    expect(body).toEqual({
      model: "jev-latest",
      state: [
        extraction.context,
        "Parent issue WT-440: Jev hint on each extraction\n\nDescription:\nJev reads each extraction.",
        "Extraction: Fix the stale comment\n\nTeam: WT\n\nBody:\nThe comment of check() names the old flag.",
        "Dialog:\n\nUser: Add the hints.\n\nAgent: I add them.",
        "Branch files:\npackages/runner/src/hints.ts",
      ],
      questions: extraction.questions,
    });
  });

  it("sends the filtered state: a secret in the extraction or the dialog goes as [redacted]", async () => {
    const fetch = fakeFetch(() => json(jevResponse()));
    const logs: string[] = [];
    const jev = createJev("t", { env: { LINEAR_TOKEN: "lin-secret-value-1234" }, fetch, log: (m) => logs.push(m) });
    await jev.extraction(
      input({
        body: "The key lin-secret-value-1234 leaks.",
        dialog: [{ author: "agent", text: "token=abcdefgh12345678" }],
      }),
    );
    const { state } = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    expect(state[2]).not.toContain("lin-secret-value-1234");
    expect(state[3]).toBe("Dialog:\n\nAgent: token=[redacted]");
    expect(logs).toEqual(["jev extraction: 2 redactions"]);
  });

  it("rejects an answer without a probability for each action", async () => {
    const { dev: _dev, ...noDev } = probabilities;
    const fetch = fakeFetch(() => json(jevResponse(noDev)));
    await expect(createJev("t", { env: {}, fetch }).extraction(input())).rejects.toMatchObject({
      failure: "rejected",
      message: "Jev: no probability for dev in the answer to action",
    });
  });

  it("tells the failure of an HTTP error as the routing call does", async () => {
    const fetch = fakeFetch(() => json({ error: "no" }, 429));
    await expect(createJev("t", { env: {}, fetch }).extraction(input())).rejects.toMatchObject({ failure: "throttled" });
  });
});

describe("extraction state", () => {
  it("says so when a part is empty", () => {
    expect(parentIssueText(null)).toBe("No parent issue.");
    expect(parentIssueText({ key: "WT-999", title: null, description: null })).toBe(
      "Parent issue WT-999 (its text is not in the store).",
    );
    expect(parentIssueText({ key: "WT-999", title: "A title", description: null })).toBe(
      "Parent issue WT-999 (its text is not in the store).",
    );
    expect(dialogText([])).toBe("No dialog.");
    expect(branchFilesText([])).toBe("No branch files.");
  });

  it("lists at most 100 branch files, then the count of the rest", () => {
    const files = Array.from({ length: 103 }, (_, i) => `f${i}.ts`);
    const lines = branchFilesText(files).split("\n");
    expect(lines).toHaveLength(102);
    expect(lines.slice(1, 3)).toEqual(["f0.ts", "f1.ts"]);
    expect(lines.at(-2)).toBe("f99.ts");
    expect(lines.at(-1)).toBe("… 3 more …");
    expect(branchFilesText(files.slice(0, 100)).split("\n")).toHaveLength(101);
  });
});

describe("branch files", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });

  // A repo with one commit on main, and a branch wt-1 checked out on it.
  function repo() {
    const dir = mkdtempSync(join(tmpdir(), "watchtower-branch-files-"));
    dirs.push(dir);
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.ts"), "a");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "a");
    git(dir, "checkout", "-q", "-b", "wt-1");
    return dir;
  }

  it("lists the paths that the commits of the branch change since the merge base", async () => {
    const dir = repo();
    writeFileSync(join(dir, "b.ts"), "b");
    writeFileSync(join(dir, "a.ts"), "a2");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "b");
    // A commit on main after the merge base is not a branch file.
    git(dir, "checkout", "-q", "main");
    writeFileSync(join(dir, "c.ts"), "c");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "c");
    git(dir, "checkout", "-q", "wt-1");
    // A change with no commit is not a branch file.
    writeFileSync(join(dir, "d.ts"), "d");

    expect(await createBranchFiles({ base: "main" })(dir)).toEqual(["a.ts", "b.ts"]);
  });

  it("lists both the old and the new path of a renamed file", async () => {
    const dir = repo();
    git(dir, "mv", "a.ts", "b.ts");
    git(dir, "commit", "-q", "-m", "mv");

    expect(await createBranchFiles({ base: "main" })(dir)).toEqual(["a.ts", "b.ts"]);
  });

  it("lists a path with a character that is not ASCII as it is, with no quotes or escapes", async () => {
    const dir = repo();
    writeFileSync(join(dir, "café.ts"), "c");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "café");

    expect(await createBranchFiles({ base: "main" })(dir)).toEqual(["café.ts"]);
  });

  it("lists a path that starts or ends with a space as it is, with the space", async () => {
    const dir = repo();
    writeFileSync(join(dir, " lead.ts"), "l");
    writeFileSync(join(dir, "trail.ts "), "t");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "spaces");

    expect(await createBranchFiles({ base: "main" })(dir)).toEqual([" lead.ts", "trail.ts "]);
  });

  it("gives no files for a branch whose commits change no file", async () => {
    const dir = repo();
    git(dir, "commit", "-q", "--allow-empty", "-m", "empty");

    expect(await createBranchFiles({ base: "main" })(dir)).toEqual([]);
  });

  it("gives no files for a branch with no commit of its own, a null worktree, or a worktree that does not exist", async () => {
    const files = createBranchFiles({ base: "main" });
    expect(await files(repo())).toEqual([]);
    expect(await files(null)).toEqual([]);
    expect(await files("/nowhere/wt-1")).toEqual([]);
  });

  it("logs a git failure and rejects", async () => {
    const logs: string[] = [];
    await expect(createBranchFiles({ base: "origin/none", log: (m) => logs.push(m) })(repo())).rejects.toThrow();
    expect(logs).toHaveLength(1);
  });
});

describe("extraction hints", () => {
  const jevWith = (extractionFn: JevPort["extraction"]) => ({ injection: vi.fn(), handoff: vi.fn(), routing: vi.fn(), extraction: vi.fn(extractionFn) });

  it("asks Jev about each pending extraction with the branch files of its worktree, and stores the hint for the question", async () => {
    const { fake, client } = fakeClient();
    fake.extractions.pendingHints.mockResolvedValue([pending(), pending({ extractionId: "e2", issue: null, dialog: [], worktree: null })]);
    const jev = jevWith(async () => ({ model: MODEL, probabilities }));
    const branchFiles = vi.fn(async (worktree: string | null) => (worktree ? ["a.ts"] : []));

    await createHints({ client, jev, branchFiles }).hint();

    expect(fake.extractions.pendingHints).toHaveBeenCalledWith("extraction@v1");
    expect(branchFiles.mock.calls).toEqual([["/wt/wt-440", "WT-440"], [null, null]]);
    expect(jev.extraction.mock.calls.map(([i]) => i)).toEqual([
      input({ files: ["a.ts"] }),
      input({ issue: null, dialog: [], files: [] }),
    ]);
    expect(fake.extractions.addHint.mock.calls).toEqual([
      ["e1", { question: "extraction@v1", model: MODEL, probabilities }],
      ["e2", { question: "extraction@v1", model: MODEL, probabilities }],
    ]);
  });

  it("stores no hint when Jev fails, goes on, and asks again on the next round", async () => {
    const { fake, client } = fakeClient();
    fake.extractions.pendingHints.mockResolvedValue([pending(), pending({ extractionId: "e2" })]);
    const jev = jevWith(async () => ({ model: MODEL, probabilities }));
    jev.extraction.mockRejectedValueOnce(new JevError("Jev: HTTP 503", "transient"));
    const logs: string[] = [];
    const hints = createHints({ client, jev, branchFiles: async () => [], log: (m) => logs.push(m) });

    await hints.hint();
    expect(fake.extractions.addHint.mock.calls.map(([id]) => id)).toEqual(["e2"]);
    expect(logs).toEqual(["hint extraction e1: JevError: Jev: HTTP 503"]);

    fake.extractions.pendingHints.mockResolvedValue([pending()]);
    await hints.hint();
    expect(fake.extractions.addHint.mock.calls.map(([id]) => id)).toEqual(["e2", "e1"]);
  });

  it("stops at once when the signal aborts while git reads the branch files", async () => {
    const { fake, client } = fakeClient();
    fake.extractions.pendingHints.mockResolvedValue([pending()]);
    const jev = jevWith(async () => ({ model: MODEL, probabilities }));
    const stop = new AbortController();
    const branchFiles = vi.fn(() => {
      stop.abort(new Error("stop"));
      return new Promise<string[]>(() => {});
    });

    await expect(createHints({ client, jev, branchFiles, log: () => {} }).hint(stop.signal)).rejects.toThrow("stop");
    expect(jev.extraction).not.toHaveBeenCalled();
    expect(fake.extractions.addHint).not.toHaveBeenCalled();
  });

  it("stores no hint when git fails on the branch files, and asks again on the next round", async () => {
    const { fake, client } = fakeClient();
    fake.extractions.pendingHints.mockResolvedValue([pending()]);
    const jev = jevWith(async () => ({ model: MODEL, probabilities }));
    const exec = vi.fn(async () => {
      throw Object.assign(new Error("git"), { stderr: "fatal: bad revision" });
    });
    const logs: string[] = [];
    const files = createBranchFiles({ base: "origin/main", exec, exists: () => true, log: (m) => logs.push(m) });
    const hints = createHints({ client, jev, branchFiles: (worktree) => files(worktree), log: (m) => logs.push(m) });

    await hints.hint();
    expect(jev.extraction).not.toHaveBeenCalled();
    expect(fake.extractions.addHint).not.toHaveBeenCalled();
    expect(logs).toEqual(["branch files /wt/wt-440: fatal: bad revision"]);

    await hints.hint();
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("logs a git failure once for each worktree until git works again for that worktree", async () => {
    const { fake, client } = fakeClient();
    fake.extractions.pendingHints.mockResolvedValue([pending(), pending({ extractionId: "e2" })]);
    const jev = jevWith(async () => ({ model: MODEL, probabilities }));
    let works = false;
    const exec = vi.fn(async () => {
      if (works) return { stdout: "", stderr: "" };
      throw Object.assign(new Error("git"), { stderr: "fatal: bad revision" });
    });
    const logs: string[] = [];
    const files = createBranchFiles({ base: "origin/main", exec, exists: () => true, log: (m) => logs.push(m) });
    const hints = createHints({ client, jev, branchFiles: (worktree) => files(worktree), log: (m) => logs.push(m) });

    await hints.hint();
    await hints.hint();
    expect(exec).toHaveBeenCalledTimes(4);
    expect(logs).toEqual(["branch files /wt/wt-440: fatal: bad revision"]);

    works = true;
    await hints.hint();
    works = false;
    await hints.hint();
    expect(logs).toEqual(["branch files /wt/wt-440: fatal: bad revision", "branch files /wt/wt-440: fatal: bad revision"]);
  });

  it("logs the git failure of a worktree again after the worktree stops existing", async () => {
    const exec = vi.fn(async () => {
      throw Object.assign(new Error("git"), { stderr: "fatal: bad revision" });
    });
    let present = true;
    const logs: string[] = [];
    const branchFiles = createBranchFiles({ base: "origin/main", exec, exists: () => present, log: (m) => logs.push(m) });

    await expect(branchFiles("/wt/wt-440")).rejects.toThrow("fatal: bad revision");
    present = false;
    await expect(branchFiles("/wt/wt-440")).resolves.toEqual([]);
    present = true;
    await expect(branchFiles("/wt/wt-440")).rejects.toThrow("fatal: bad revision");
    expect(logs).toEqual(["branch files /wt/wt-440: fatal: bad revision", "branch files /wt/wt-440: fatal: bad revision"]);
  });

  it("sends no part of a key block that the cut to 8,000 characters would split", async () => {
    const { fake, client } = fakeClient();
    const key = "-----BEGIN PRIVATE KEY-----\n" + ("A".repeat(64) + "\n").repeat(20) + "-----END PRIVATE KEY-----\n";
    fake.extractions.pendingHints.mockResolvedValue([pending({ dialog: [{ author: "agent", text: key + "x".repeat(7_000) }] })]);
    const fetch = fakeFetch(() => json(jevResponse()));
    const logs: string[] = [];
    const jev = createJev("t", { env: {}, fetch, log: (m) => logs.push(m) });
    await createHints({ client, jev, branchFiles: async () => [], log: (m) => logs.push(m) }).hint();

    const { state } = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    expect(state[3]).not.toMatch(/A{64}/);
    expect(state[3]).toContain("[redacted]");
    expect(logs).toEqual(["jev extraction: 1 redactions"]);
    expect(fake.extractions.addHint).toHaveBeenCalledTimes(1);
  });

  it("cuts the dialog to 8,000 characters after the filter, newest kept", async () => {
    const fetch = fakeFetch(() => json(jevResponse()));
    const jev = createJev("t", { env: {}, fetch });
    await jev.extraction(input({ dialog: [{ author: "user", text: "old" }, { author: "agent", text: "b".repeat(9_000) }] }));
    const { state } = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    expect(state[3]).toBe(`Dialog:\n\nAgent: ${"b".repeat(8_000)}`);
  });

  it("does not ask Jev again about an extraction it refused", async () => {
    const { fake, client } = fakeClient();
    fake.extractions.pendingHints.mockResolvedValue([pending()]);
    const jev = jevWith(async () => {
      throw new JevError("Jev: HTTP 400", "rejected");
    });
    const hints = createHints({ client, jev, branchFiles: async () => [], log: () => {} });
    await hints.hint();
    await hints.hint();
    expect(jev.extraction).toHaveBeenCalledTimes(1);
  });

  it("stops the round on a 401 or a 429 of a sighting, before the extractions", async () => {
    for (const status of [401, 429]) {
      const { fake, client } = fakeClient();
      fake.sightings.pendingHints.mockResolvedValue([
        { sightingId: "si1", issue: "WT-30", title: "t", description: "", updatedAt: "2026-10-24T10:00:00.000Z" },
      ]);
      fake.extractions.pendingHints.mockResolvedValue([pending()]);
      const fetch = fakeFetch(() => json({ error: "no" }, status));
      await createHints({ client, jev: createJev("t", { env: {}, fetch }), branchFiles: async () => [], log: () => {} }).hint();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fake.extractions.pendingHints).not.toHaveBeenCalled();
    }
  });

  it("stops the round on a 401 of an extraction, and logs it once", async () => {
    const { fake, client } = fakeClient();
    fake.extractions.pendingHints.mockResolvedValue([pending(), pending({ extractionId: "e2" })]);
    const fetch = fakeFetch(() => json({ error: "bad token" }, 401));
    const logs: string[] = [];
    const hints = createHints({ client, jev: createJev("t", { env: {}, fetch }), branchFiles: async () => [], log: (m) => logs.push(m) });
    await hints.hint();
    await hints.hint();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(logs).toEqual(["hints: JevError: Jev: HTTP 401. The sightings and the extractions get no hint until Jev takes JEV_API_TOKEN."]);
  });

  it("stops the round on a 429 of an extraction, logs it once, and asks again on the next round", async () => {
    const { fake, client } = fakeClient();
    fake.extractions.pendingHints.mockResolvedValue([pending(), pending({ extractionId: "e2" })]);
    const fetch = fakeFetch(() => json({ error: "slow down" }, 429));
    const logs: string[] = [];
    const hints = createHints({ client, jev: createJev("t", { env: {}, fetch }), branchFiles: async () => [], log: (m) => logs.push(m) });
    await hints.hint();
    expect(fetch).toHaveBeenCalledTimes(1);
    await hints.hint();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fake.extractions.addHint).not.toHaveBeenCalled();
    expect(logs).toEqual(["hints: JevError: Jev: HTTP 429. The round stops."]);
  });
});

describe("serve", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function setup(jev?: JevPort, prBase?: string) {
    const { fake, client } = fakeClient();
    const runner = createRunner({
      processes: fakeProcesses(),
      team: "WT",
      bundleFs: memoryBundleFs(),
      lease: TEST_LEASE,
      prBase,
      client,
      query: () => (async function* () {})(),
      linear: fakeLinear(),
      github: fakeGitHub(),
      worktrees: fakeWorktrees(),
      pollMs: 1,
      hintMs: 0,
      jev,
      log: () => {},
    });
    return { fake, runner };
  }

  async function serveUntil(runner: ReturnType<typeof createRunner>, done: () => boolean) {
    const stop = new AbortController();
    const serving = runner.serve(stop.signal);
    await vi.waitFor(() => expect(done()).toBe(true));
    stop.abort();
    await serving;
    await runner.stop();
  }

  it("gives the pending extractions a hint on a tick", async () => {
    const jev = { injection: vi.fn(), handoff: vi.fn(), routing: vi.fn(), extraction: vi.fn(async () => ({ model: MODEL, probabilities })) };
    const { fake, runner } = setup(jev);
    // A worktree that does not exist has no branch files.
    fake.extractions.pendingHints.mockResolvedValue([pending({ worktree: "/nowhere/wt-440" })]);
    await serveUntil(runner, () => fake.extractions.addHint.mock.calls.length > 0);
    expect(jev.extraction).toHaveBeenCalledWith(expect.objectContaining({ files: [] }), expect.anything());
    expect(fake.extractions.addHint).toHaveBeenCalledWith("e1", { question: "extraction@v1", model: MODEL, probabilities });
  });

  it("reads the branch files since origin/<prBase>", async () => {
    // A repo with origin/develop and no origin/main, and a branch with one commit of its own.
    const dir = mkdtempSync(join(tmpdir(), "watchtower-branch-files-"));
    dirs.push(dir);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });
    git("init", "-q", "-b", "develop");
    writeFileSync(join(dir, "a.ts"), "a");
    git("add", ".");
    git("commit", "-q", "-m", "a");
    git("update-ref", "refs/remotes/origin/develop", "HEAD");
    git("checkout", "-q", "-b", "wt-1");
    writeFileSync(join(dir, "b.ts"), "b");
    git("add", ".");
    git("commit", "-q", "-m", "b");

    const jev = { injection: vi.fn(), handoff: vi.fn(), routing: vi.fn(), extraction: vi.fn(async () => ({ model: MODEL, probabilities })) };
    const { fake, runner } = setup(jev, "develop");
    fake.extractions.pendingHints.mockResolvedValue([pending({ worktree: dir })]);
    await serveUntil(runner, () => fake.extractions.addHint.mock.calls.length > 0);
    expect(jev.extraction).toHaveBeenCalledWith(expect.objectContaining({ files: ["b.ts"] }), expect.anything());
  });

  it("asks for no extraction hint without a Jev port, and the runner starts", async () => {
    const { fake, runner } = setup(undefined);
    fake.extractions.pendingHints.mockResolvedValue([pending()]);
    await serveUntil(runner, () => fake.runs.claim.mock.calls.length >= 3);
    expect(fake.extractions.pendingHints).not.toHaveBeenCalled();
    expect(fake.extractions.addHint).not.toHaveBeenCalled();
  });
});
