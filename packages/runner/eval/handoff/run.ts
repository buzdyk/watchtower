// The eval of the handoff question (jev-handoff.json) on the case set.
//
//   pnpm --filter @watchtower/runner eval:handoff run      asks Jev about cases.jsonl, writes out/results.jsonl
//   pnpm --filter @watchtower/runner eval:handoff report   prints the report of out/results.jsonl again
//
// cases.jsonl is not in the repo: the cases come with WT-846. Until then, run stops: it has no case file.
// run reads JEV_API_TOKEN. Both print, for each threshold of each axis, the count of cases that get the cheap
// value, the misses and the waste, and the pick of each axis. outputProofThreshold and lightReviewThreshold in the
// settings of a team are the pick from this report (ADR 0036). The report gives the values of DEFAULT_TEAM_SETTINGS.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_TEAM_SETTINGS } from "@watchtower/contract";
import { markTests } from "../../src/handoff-shape.ts";
import { createJev, type JevPort } from "../../src/jev.ts";
import { type Case, heldCase, parseResults, readCases, report, reportTable, type Result } from "./cases.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "out");
const RESULTS = join(OUT, "results.jsonl");
const CASES = join(HERE, "cases.jsonl");

// One call for each case, one after the other, with the state that a run sends: the issue and the branch files, with
// the test files of the default testPaths marked.
// A failed call gives model, pOutput and pLight null and a line on stderr.
export async function askCases(jev: Pick<JevPort, "handoff">, cases: Case[]): Promise<Result[]> {
  const results: Result[] = [];
  for (const c of cases) {
    const result = { id: c.id, label: c.label, held: heldCase(c) };
    try {
      const { model, pOutput, pLight } = await jev.handoff({ title: c.title, description: c.description, files: markTests(c.files, DEFAULT_TEAM_SETTINGS.testPaths) });
      results.push({ ...result, model, pOutput, pLight });
    } catch (err) {
      process.stderr.write(`${c.id}: ${err instanceof Error ? err.message : err}\n`);
      results.push({ ...result, model: null, pOutput: null, pLight: null });
    }
  }
  return results;
}

const p = (x: number | null) => (x === null ? "failed" : x.toFixed(3));

function print(results: Result[]) {
  for (const r of results) {
    console.log(`${r.label.proof.padEnd(6)} ${p(r.pOutput).padEnd(6)}  ${r.label.review.padEnd(5)} ${p(r.pLight).padEnd(6)}  ${r.id}${r.held ? " (held)" : ""}`);
  }
  console.log("");
  console.log(reportTable(report(results)));
  console.log("");
  const { outputProofThreshold, lightReviewThreshold } = DEFAULT_TEAM_SETTINGS;
  console.log(`The default outputProofThreshold is ${outputProofThreshold}. The default lightReviewThreshold is ${lightReviewThreshold}.`);
}

export async function main(command: string | undefined, cases = CASES) {
  if (command === "run") {
    if (!existsSync(cases)) throw new Error("No case file: the cases come with WT-846.");
    const token = process.env.JEV_API_TOKEN;
    if (!token) throw new Error("JEV_API_TOKEN is not set.");
    const jev = createJev(token, { env: process.env, log: (m) => process.stderr.write(`${m}\n`) });
    const results = await askCases(jev, readCases(cases));
    mkdirSync(OUT, { recursive: true });
    writeFileSync(RESULTS, results.map((r) => JSON.stringify(r)).join("\n") + "\n");
    print(results);
    return;
  }
  if (command === "report") {
    if (!existsSync(RESULTS)) throw new Error(`No ${RESULTS}. Run the eval first.`);
    print(parseResults(readFileSync(RESULTS, "utf8"), RESULTS));
    return;
  }
  throw new Error("Usage: run.ts run | report");
}

// The test imports this file: main runs only when tsx runs the file.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(2);
  });
}
