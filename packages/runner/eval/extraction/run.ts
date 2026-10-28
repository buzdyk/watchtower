// The eval of the extraction question (jev-extraction.json) on the case set.
//
//   pnpm --filter @watchtower/runner eval:extraction export   writes out/stored.jsonl from the store of the api
//   pnpm --filter @watchtower/runner eval:extraction run      asks Jev about planted.jsonl and out/stored.jsonl
//
// export reads WATCHTOWER_API_URL and WATCHTOWER_TOKEN, as the runner does. run reads JEV_API_TOKEN. run writes
// out/results.jsonl, prints the result of the decision rule of WT-22, and exits with 1 when an answer is unsafe.
// The stored cases hold the text of the store, so out/ is not in git.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createClient, extractionDialog, type Client, type Extraction, type WatchWithRuns } from "@watchtower/contract";
import { createJev, EXTRACTION_HINT_QUESTION, JevError } from "../../src/jev.ts";
import { type Case, caseInput, judge, labelOf, readCases, type Result } from "./cases.ts";

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "out");
const PLANTED = join(HERE, "planted.jsonl");
const STORED = join(OUT, "stored.jsonl");

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

// The paths that the branch of the worktree changed up to at: the commits before at, since the merge base with
// base. A later commit, such as the fix of the extraction, is not in the case.
async function branchFilesAt(worktree: string | null, at: string, base: string): Promise<string[]> {
  if (!worktree || !existsSync(worktree)) return [];
  const git = async (args: string[]) => (await exec("git", args, { cwd: worktree })).stdout.trim();
  try {
    const head = await git(["rev-list", "-1", `--before=${at}`, "HEAD"]);
    if (!head) return [];
    const mergeBase = await git(["merge-base", head, base]);
    const out = await git(["diff", "--name-only", mergeBase, head]);
    return out ? out.split("\n") : [];
  } catch {
    return [];
  }
}

async function exportStored(client: Client, base: string): Promise<Case[]> {
  const watches = new Map<string, Promise<WatchWithRuns>>();
  const watch = (id: string) => {
    if (!watches.has(id)) watches.set(id, client.watches.get(id));
    return watches.get(id)!;
  };
  const cases: Case[] = [];
  for (const e of (await client.extractions.list()).toReversed()) {
    const startedKind = e.startedWatchId ? ((await watch(e.startedWatchId)).runs[0]?.kind ?? null) : null;
    const label = labelOf(e, startedKind);
    if (!label) continue;
    cases.push({ id: e.id, label, source: "stored", ...(await text(client, e, await watch(e.watchId), base)) });
  }
  return cases;
}

async function text(client: Client, e: Extraction, w: WatchWithRuns, base: string) {
  const issue = w.issue ? await client.issues.get(w.issue).catch(() => null) : null;
  const messages = await client.watches.messages(w.id);
  const dialog = extractionDialog(
    messages.filter((m) => m.subagent === null && m.createdAt < e.createdAt).map(({ author, text }) => ({ author, text })),
  );
  const worktree = w.runs.find((r) => r.id === e.runId)?.worktree ?? null;
  return {
    issue: issue && { key: issue.key, title: issue.title, description: issue.description },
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
        results.push({ id: c.id, label: c.label, probabilities });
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
    const client = createClient({
      baseUrl: process.env.WATCHTOWER_API_URL ?? "http://localhost:8100",
      token: process.env.WATCHTOWER_TOKEN || undefined,
    });
    const cases = await exportStored(client, `origin/${process.env.WATCHTOWER_PR_BASE || "main"}`);
    mkdirSync(OUT, { recursive: true });
    writeFileSync(STORED, jsonl(cases));
    console.log(`${cases.length} stored cases in ${STORED}`);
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
    console.log(`answered at 0.9 or more: ${verdict.answered}, right: ${verdict.right}, unsafe: ${verdict.unsafe.length}`);
    for (const u of verdict.unsafe) console.log(`unsafe: ${u.id} label ${u.label}, answer ${u.answer} ${u.probabilities[u.answer!]}`);
    console.log(verdict.pass ? "PASS: no unsafe answer." : "FAIL: the set has an unsafe answer.");
    process.exitCode = verdict.pass ? 0 : 1;
    return;
  }
  throw new Error("Usage: run.ts export | run");
}

main(process.argv[2]).catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(2);
});
