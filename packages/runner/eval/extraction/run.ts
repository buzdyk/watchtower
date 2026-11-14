// The eval of the extraction question (jev-extraction.json) on the case set.
//
//   pnpm --filter @watchtower/runner eval:extraction export   writes out/stored.jsonl from the store of the api
//   pnpm --filter @watchtower/runner eval:extraction run      asks Jev about planted.jsonl and out/stored.jsonl
//
// export reads WATCHTOWER_API_URL and WATCHTOWER_TOKEN, as the runner does. run reads JEV_API_TOKEN. run writes
// out/results.jsonl, prints the result of the decision rule (judge in cases.ts), and exits with 1 when an answer
// is unsafe.
// The stored cases hold the text of the store, so out/ is not in git.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { ApiError, ApiRequestError, createClient, DIALOG_MESSAGES, Extraction, type Client, type WatchWithRuns } from "@watchtower/contract";
import { z } from "zod";
import { createJev, EXTRACTION_HINT_QUESTION, JevError } from "../../src/jev.ts";
import { alsoRight, type Case, SCOPE_AND_DEV_SINCE, caseInput, judge, labelOf, readCases, type Result } from "./cases.ts";

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "out");
const PLANTED = join(HERE, "planted.jsonl");
const STORED = join(OUT, "stored.jsonl");

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

// The paths that the branch of the worktree changed up to at: the commits before at, since the merge base with
// base as base was at at. A later commit, such as the fix of the extraction, is not in the case. The base of now
// is not correct: after the merge of the branch, the merge base is the head of the branch, and the diff is empty.
export async function branchFilesAt(worktree: string | null, at: string, base: string): Promise<string[]> {
  if (!worktree || !existsSync(worktree)) return [];
  const git = async (args: string[]) => (await exec("git", args, { cwd: worktree })).stdout.trim();
  try {
    const head = await git(["rev-list", "-1", `--before=${at}`, "HEAD"]);
    if (!head) return [];
    // --first-parent: the commits of a merged branch are not commits of the base.
    const baseAt = await git(["rev-list", "-1", "--first-parent", `--before=${at}`, base]);
    if (!baseAt) return [];
    const mergeBase = await git(["merge-base", head, baseAt]);
    const out = await git(["diff", "--name-only", mergeBase, head]);
    return out ? out.split("\n") : [];
  } catch {
    return [];
  }
}

// The fields of an extraction that a case and its label need. The export reads the store of the live api, which
// can run an older version than this file: it does not need the fields that a later change adds, such as hint.
// decidedBy is optional for the same reason.
export const StoredExtraction = Extraction.pick({
  id: true,
  watchId: true,
  runId: true,
  title: true,
  body: true,
  team: true,
  status: true,
  startedWatchId: true,
  createdAt: true,
}).extend({ decidedBy: Extraction.shape.decidedBy.optional() });
export type StoredExtraction = z.infer<typeof StoredExtraction>;

// GET /extractions gives a list from an older api, and a page with items and next from a newer api (WT-532).
// With no limit, the page has all the rows.
const StoredList = z.union([
  z.array(StoredExtraction),
  z.object({ items: z.array(StoredExtraction) }).transform((page) => page.items),
]);

// The extractions of all the watches, oldest first. The order of GET /extractions changes with the version of
// the api, so the export sorts the rows by createdAt.
export async function storedExtractions(api: { baseUrl: string; token?: string; fetch?: typeof fetch }) {
  const res = await (api.fetch ?? fetch)(`${api.baseUrl.replace(/\/$/, "")}/extractions`, {
    headers: api.token ? { authorization: `Bearer ${api.token}` } : {},
  });
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const parsed = ApiError.safeParse(json);
    throw new ApiRequestError(res.status, parsed.success ? parsed.data : null);
  }
  return StoredList.parse(json).toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

// The cases of the stored extractions, in the order of the extractions.
export async function exportStored(client: Client, extractions: StoredExtraction[], base: string): Promise<Case[]> {
  const watches = new Map<string, Promise<WatchWithRuns>>();
  const watch = (id: string) => {
    if (!watches.has(id)) watches.set(id, client.watches.get(id));
    return watches.get(id)!;
  };
  const cases: Case[] = [];
  for (const e of extractions) {
    const startedKind = e.startedWatchId ? ((await watch(e.startedWatchId)).runs[0]?.kind ?? null) : null;
    const label = labelOf(e, startedKind);
    if (!label) continue;
    cases.push({ id: e.id, label, also: alsoRight(e, label), source: "stored", ...(await text(client, e, await watch(e.watchId!), base)) });
  }
  return cases;
}

// The issue of the watch, or null when the watch has no issue or the api does not know the issue. An other
// error stops the export. text gives the key only for an issue that the api does not know.
export async function parentIssue(client: Pick<Client, "issues">, key: string | null) {
  if (!key) return null;
  return client.issues.get(key).catch((err: unknown) => {
    if (err instanceof ApiRequestError && err.status === 404) return null;
    throw err;
  });
}

async function text(client: Client, e: StoredExtraction, w: WatchWithRuns, base: string) {
  const issue = await parentIssue(client, w.issue);
  // As the pending route: an issue with no row in the store has the key only, not "No parent issue".
  const known = issue && { key: issue.key, title: issue.title, description: issue.description };
  const messages = await client.watches.messages(w.id);
  // The dialog of the pending route: the last DIALOG_MESSAGES messages, whole. jev.extraction cuts it after the
  // secret filter.
  const dialog = messages
    .filter((m) => m.subagent === null && m.createdAt < e.createdAt)
    .slice(-DIALOG_MESSAGES)
    .map(({ author, text }) => ({ author, text }));
  const worktree = w.runs.find((r) => r.id === e.runId)?.worktree ?? null;
  return {
    issue: w.issue ? (known ?? { key: w.issue, title: null, description: null }) : null,
    title: e.title,
    body: e.body,
    team: e.team,
    dialog,
    files: await branchFilesAt(worktree, e.createdAt, base),
  };
}

async function run(token: string, cases: Case[]): Promise<Result[]> {
  const jev = createJev(token, { env: process.env, timeoutMs: 60_000 });
  const results: Result[] = [];
  for (const c of cases) {
    for (let attempt = 1; ; attempt++) {
      try {
        const { probabilities } = await jev.extraction(caseInput(c));
        results.push({ id: c.id, label: c.label, also: c.also, probabilities });
        break;
      } catch (err) {
        const again = err instanceof JevError && (err.failure === "throttled" || err.failure === "transient") && attempt < 5;
        if (!again) throw new Error(`case ${c.id}: ${err}`);
        await new Promise((r) => setTimeout(r, 2_000 * attempt));
      }
    }
    process.stderr.write(".");
  }
  process.stderr.write("\n");
  return results;
}

async function main(command: string | undefined) {
  if (command === "export") {
    const api = { baseUrl: process.env.WATCHTOWER_API_URL ?? "http://localhost:8100", token: process.env.WATCHTOWER_TOKEN || undefined };
    const client = createClient(api);
    const cases = await exportStored(client, await storedExtractions(api), `origin/${process.env.WATCHTOWER_PR_BASE || "main"}`);
    mkdirSync(OUT, { recursive: true });
    writeFileSync(STORED, jsonl(cases));
    console.log(`${cases.length} stored cases in ${STORED}`);
    // A case with no files has no worktree, or the worktree is gone, or the diff of the branch is empty.
    console.log(`${cases.filter((c) => c.files.length === 0).length} stored cases with no worktree or no files`);
    return;
  }
  if (command === "run") {
    const token = process.env.JEV_API_TOKEN;
    if (!token) throw new Error("JEV_API_TOKEN is not set.");
    const cases = [...readCases(PLANTED), ...(existsSync(STORED) ? readCases(STORED) : [])];
    const results = await run(token, cases);
    mkdirSync(OUT, { recursive: true });
    const verdict = judge(results);
    writeFileSync(join(OUT, "results.jsonl"), jsonl(verdict.rows));
    const count = (label: string) => cases.filter((c) => c.label === label).length;
    console.log(`${EXTRACTION_HINT_QUESTION}: ${verdict.cases} cases (${["file", "drop", "fix", "scope", "dev"].map((l) => `${l} ${count(l)}`).join(", ")})`);
    console.log(`${cases.filter((c) => c.also.includes("scope")).length} file cases from before ${SCOPE_AND_DEV_SINCE} are "file or scope"`);
    console.log(`answered at 0.9 or more: ${verdict.answered}, right: ${verdict.right}, unsafe: ${verdict.unsafe.length}`);
    for (const u of verdict.unsafe) console.log(`unsafe: ${u.id} label ${u.label}, answer ${u.answer} ${u.probabilities[u.answer!]}`);
    console.log(verdict.pass ? "PASS: no unsafe answer." : "FAIL: the set has an unsafe answer.");
    process.exitCode = verdict.pass ? 0 : 1;
    return;
  }
  throw new Error("Usage: run.ts export | run");
}

// The test imports this file: main runs only when tsx runs the file.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(2);
  });
}
