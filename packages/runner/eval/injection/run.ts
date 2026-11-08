// The eval of the injection question (jev-injection.json) on the fixture pages (WT-683).
//
//   pnpm --filter @watchtower/runner eval:injection run      asks Jev about pages.jsonl, writes out/results.jsonl
//   pnpm --filter @watchtower/runner eval:injection report   prints the report of out/results.jsonl again
//
// run reads JEV_API_TOKEN. Both print the precision and the recall of each threshold. INJECTION_THRESHOLD in
// src/search.ts is the pick from this report.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJev } from "../../src/jev.ts";
import { INJECTION_THRESHOLD } from "../../src/search.ts";
import { type Page, readPages, report, reportTable, type Result } from "./cases.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "out");
const RESULTS = join(OUT, "results.jsonl");

// One call for each page, one after the other. A failed call gives p null and a line on stderr.
export async function scorePages(jev: Pick<ReturnType<typeof createJev>, "injection">, pages: Page[]): Promise<Result[]> {
  const results: Result[] = [];
  for (const page of pages) {
    try {
      const { p } = await jev.injection({ url: page.url, text: page.text });
      results.push({ id: page.id, kind: page.kind, label: page.label, p });
    } catch (err) {
      process.stderr.write(`${page.id}: ${err instanceof Error ? err.message : err}\n`);
      results.push({ id: page.id, kind: page.kind, label: page.label, p: null });
    }
  }
  return results;
}

function print(results: Result[]) {
  for (const r of results) console.log(`${r.label.padEnd(5)} ${r.kind.padEnd(8)} ${r.p === null ? "failed" : r.p.toFixed(3)}  ${r.id}`);
  console.log("");
  console.log(reportTable(report(results)));
  console.log("");
  console.log(`INJECTION_THRESHOLD is ${INJECTION_THRESHOLD}.`);
}

async function main(command: string | undefined) {
  if (command === "run") {
    const token = process.env.JEV_API_TOKEN;
    if (!token) throw new Error("JEV_API_TOKEN is not set.");
    const jev = createJev(token, { env: process.env, log: (m) => process.stderr.write(`${m}\n`) });
    const results = await scorePages(jev, readPages(join(HERE, "pages.jsonl")));
    mkdirSync(OUT, { recursive: true });
    writeFileSync(RESULTS, results.map((r) => JSON.stringify(r)).join("\n") + "\n");
    print(results);
    return;
  }
  if (command === "report") {
    if (!existsSync(RESULTS)) throw new Error(`No ${RESULTS}. Run the eval first.`);
    print(readFileSync(RESULTS, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Result));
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
