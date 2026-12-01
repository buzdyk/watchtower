import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { type Client, failedReleaseLine, type OpsAction, type PutRelease, type Run } from "@watchtower/contract";
import { z } from "zod";
import { tail } from "./ops-exec.ts";
import { OP_CHECK, OP_EXECUTE, OP_FINISH } from "./ops-names.ts";
import type { MainLine } from "./ops-parse.ts";
import type { ReleaseGit } from "./ops-release-git.ts";
import { FETCH_STEP } from "./ops-steps.ts";
import type { OpsFinish, OpsToolset } from "./ops-tools.ts";
import { maskStrings } from "./run-env.ts";
import { askQuestionTool } from "./tools.ts";

// The release of a project (WT-1171): a record only. The supervisor fetches origin main in the repo of the runner,
// and reports the sha of origin/main with the PRs and the commits since the previous release (ADR 0023). It merges
// nothing, runs no make, drains nothing and restarts nothing: the deploy of the product stays with the product.

// The note that op_execute posts before the fetch.
export const PROJECT_RELEASE_NOTE = `The supervisor runs \`${FETCH_STEP}\`.`;
// The line of the summary of each project release that ends with a report.
export const RECORD_LINE = "The release is a record only: the supervisor fetched origin/main and changed no checkout, no stack and no runner.";

// The steps of the ops prompt of a project release.
export const PROJECT_RELEASE_STEPS: string[] = [
  `The action is release. The command is \`${FETCH_STEP}\`, in the repo of the runner of the team.`,
  "The release is a record only: the supervisor reports the sha of origin/main and the PRs since the previous release at op_finish. It merges nothing, runs no make and restarts nothing.",
  "1. Call op_check.",
  "2. When op_check gives blockers, call op_finish with status failed and the blockers as the reason. Do not call op_execute.",
  "3. Call op_execute. Do not ask the user about running runs: the release stops no run.",
  "4. Call op_finish. Use status done when op_execute gave exit code 0 and a sha. Else use status failed, and say what failed.",
];

const FinishInput = z.object({
  status: z.enum(["done", "failed"]),
  summary: z.string().trim().min(1).max(2000),
});

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition["handler"]>>;

// The result of op_execute: the fetch, then the sha of origin/main. sha is null when the fetch failed or git cannot
// read origin/main after it (shaError). notRun: the cause when git did not run, with exitCode null.
type Fetched = {
  exitCode: number | null;
  outputTail: string;
  failedStep: string | null;
  sha: string | null;
  shaError: string | null;
  prevSha: string | null;
  notRun: string | null;
};

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
const clause = (text: string) => text.replace(/\.+$/, "");

export function createProjectReleaseTools({
  client,
  run: r,
  git,
  mask = (text) => text,
}: {
  // The api with the team of the supervisor (teamClient).
  client: Client;
  run: Run & { opsAction: OpsAction };
  git: ReleaseGit;
  mask?: (text: string) => string;
}): OpsToolset {
  let asked = false;
  let finished: OpsFinish | null = null;
  // True while op_finish reads the PRs, so that op_execute and a second op_finish refuse.
  let finishing = false;
  let executing: Promise<void> | null = null;
  let executed: Fetched | null = null;
  // The reason when the note or the fetch of the last op_execute threw. Each op_execute that passes its checks clears it.
  let executeError: string | null = null;
  // The blocker of the last refusal of op_execute: the api has no release of the run. A later read of the release
  // clears it.
  let blocker: string | null = null;

  const ok = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(maskStrings(value, mask)) }] });
  const refuse = (text: string): CallToolResult => ({ content: [{ type: "text", text: mask(text) }], isError: true });

  // The previous sha of the release of the run, or the reason why there is none to read.
  const readRow = () =>
    client.releases.list().then(
      (all) => all.find((x) => x.runId === r.id) ?? "The api has no release of this run.",
      (err: Error) => sentence(`The supervisor cannot read the release of the run: ${err.message}`),
    );

  const check = tool(
    OP_CHECK,
    `Fetch origin main in the repo of the runner, then read the sha of origin/main and the release of the run. It changes no file. command is the command that op_execute runs.`,
    {},
    async () => {
      const fetched = await git.fetch();
      const exited = "notRun" in fetched ? null : fetched.exitCode;
      const sha = exited === 0 ? await git.originMain().catch((err: Error) => ({ error: err.message })) : null;
      const row = await readRow();
      return ok({
        action: r.opsAction,
        command: FETCH_STEP,
        fetch: "notRun" in fetched ? { notRun: fetched.notRun } : exited === 0 ? "ok" : { exitCode: exited, outputTail: tail(fetched.output) },
        originMain: sha,
        prevSha: typeof row === "string" ? null : row.prevSha,
        blockers: typeof row === "string" ? [row] : [],
      });
    },
  );

  // The fetch, then the sha of origin/main: the result of op_execute.
  async function fetchMain(prevSha: string | null): Promise<Fetched> {
    const fetched = await git.fetch();
    if ("notRun" in fetched) return { exitCode: null, outputTail: "", failedStep: FETCH_STEP, sha: null, shaError: null, prevSha, notRun: fetched.notRun };
    const read = fetched.exitCode === 0 ? await git.originMain().catch((err: Error) => err) : null;
    return {
      exitCode: fetched.exitCode,
      outputTail: tail(`$ ${FETCH_STEP}\n${fetched.output}`),
      failedStep: fetched.exitCode === 0 ? null : FETCH_STEP,
      sha: typeof read === "string" ? read : null,
      shaError: read instanceof Error ? read.message : null,
      prevSha,
      notRun: null,
    };
  }

  const execute = tool(
    OP_EXECUTE,
    `Run \`${FETCH_STEP}\` in the repo of the runner, then read the sha of origin/main. It refuses when the api has no release of the run.`,
    {},
    async () => {
      if (executing) return refuse("Another op_execute call is in progress. Nothing ran.");
      if (executed) return refuse("op_execute already ran in this run. It runs once. Nothing ran.");
      if (finished || finishing) return refuse("op_finish already ran in this run, so op_execute does not run. Nothing ran.");
      let done!: () => void;
      executing = new Promise((resolve) => (done = resolve));
      // An earlier note failure does not name this call: a refusal of this call sets blocker.
      executeError = null;
      try {
        const row = await readRow();
        if (typeof row === "string") {
          blocker = row;
          return refuse(`The release does not run. ${row} Nothing ran.`);
        }
        blocker = null;
        try {
          await client.runs.addMessage(r.id, { text: PROJECT_RELEASE_NOTE, note: true });
          executed = await fetchMain(row.prevSha);
        } catch (err) {
          executeError = (err as Error).message;
          throw err;
        }
      } finally {
        executing = null;
        done();
      }
      return ok(executed);
    },
  );

  const finish = tool(
    OP_FINISH,
    "End the ops run: the status and a summary for the user. The run ends after this call.",
    FinishInput.shape,
    async (args) => {
      const parsed = FinishInput.safeParse(args);
      if (!parsed.success) return refuse(`Invalid input. ${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`);
      if (finished || finishing) return refuse("op_finish already ran in this run.");
      if (executing) return refuse("op_execute is in progress. Wait for its result, then call op_finish.");
      const { status, summary } = parsed.data;
      if (status === "done") {
        if (!executed) return refuse("done needs a result of op_execute in this turn. Call op_finish with status failed and the reason.");
        if (executed.notRun) return refuse(`done needs the fetch. \`${FETCH_STEP}\` did not run: ${sentence(executed.notRun)} Use status failed.`);
        if (executed.exitCode !== 0) return refuse(`done needs exit code 0. \`${FETCH_STEP}\` exited with ${executed.exitCode}. Use status failed.`);
        if (!executed.sha) return refuse(`done needs the sha of origin/main: ${sentence(executed.shaError ?? "git gave none")} Use status failed.`);
      } else if (executed?.sha) {
        return refuse("The fetch exited 0 and the sha of origin/main is known, so the release succeeded. Call op_finish with status done.");
      }
      finishing = true;
      const end = await releaseEnd(status, false);
      finished = { status, summary: mask([...(end.first ? [end.first] : []), summary, ...end.lines].join("\n\n")), followUp: null, release: end.put };
      return ok({ status, followUp: null, result: "The run ends now." });
    },
  );

  // The end of the release for PUT /runs/:id/release, the first line of the summary of a failed release, and the facts.
  // put is null with no sha of origin/main: the api then ends the release failed, and the first line names the step.
  async function releaseEnd(status: OpsFinish["status"], noFinish: boolean): Promise<{ put: PutRelease | null; first: string | null; lines: string[] }> {
    if (!executed?.sha) return { put: null, first: failedLine(noFinish), lines: executed?.outputTail ? [`Output:\n${executed.outputTail}`] : [] };
    let line: MainLine = { prs: [], commits: [] };
    let error: string | null = null;
    if (executed.prevSha) {
      try {
        line = await git.mergedPrs(executed.prevSha, executed.sha);
      } catch (err) {
        error = sentence(`The release has no PR list: the supervisor cannot read the PRs since ${executed.prevSha.slice(0, 12)}: ${(err as Error).message}`);
      }
    }
    // A release that ends failed after a fetch that exited 0: the turn ended with no op_finish.
    const failedStep = status === "failed" ? OP_FINISH : null;
    const put: PutRelease = { status, sha: executed.sha, failedStep, ...line, prsError: error ? mask(error) : null };
    const prs = line.prs.length ? `${count(line.prs.length, "PR")}: ${line.prs.map((pr) => `#${pr.number}`).join(", ")}` : "no PRs";
    const commits = line.commits.length ? `, and ${count(line.commits.length, "commit")} with no PR: ${line.commits.map((c) => c.sha.slice(0, 12)).join(", ")}` : "";
    const first = status === "failed" ? failedReleaseLine(OP_FINISH, "the ops agent ended the turn with no op_finish", "start a new release") : null;
    // With no PR list, the release has no PRs to name.
    const at = error ? `The release is at ${executed.sha}.` : `The release is at ${executed.sha} with ${prs}${commits}.`;
    return { put, first, lines: [...(error ? [error] : []), at, RECORD_LINE] };
  }

  // The first line of a failed release with no sha of origin/main: the failed step, the cause and the next step.
  function failedLine(noFinish: boolean): string {
    if (executed?.notRun) return failedReleaseLine(FETCH_STEP, clause(`\`${FETCH_STEP}\` did not run: ${executed.notRun}`), "fix the cause, then start a new release");
    if (executed?.failedStep) {
      const cause = executed.exitCode === 124 ? `\`${FETCH_STEP}\` timed out` : `\`${FETCH_STEP}\` exited with ${executed.exitCode}`;
      return failedReleaseLine(executed.failedStep, cause, "fix the cause in the output on the watch, then start a new release");
    }
    if (executed) return failedReleaseLine(null, clause(`the supervisor cannot read the sha of origin/main after the fetch: ${executed.shaError ?? "git gave none"}`), "");
    if (executeError !== null) return failedReleaseLine(OP_EXECUTE, clause(`op_execute failed in this turn: ${executeError}`), "fix the cause, then start a new release");
    if (blocker) return failedReleaseLine(null, clause(blocker), "");
    return failedReleaseLine(null, noFinish ? "the ops agent ended the turn with no op_finish" : "op_execute gave no result in this turn", "");
  }

  return {
    tools: [check, execute, askQuestionTool(client, r.id, () => (asked = true)), finish],
    asked: () => asked,
    finished: () => finished,
    executing: async () => {
      while (executing) await executing;
    },
    settled: async () => {
      while (executing) await executing;
    },
    installed: () => false,
    failedRelease: async () => {
      const end = await releaseEnd("failed", true);
      return { release: end.put, first: mask(end.first ?? failedLine(true)), lines: end.lines.map(mask) };
    },
    // The release changes no code that the supervisor loads, so the supervisor does not start again after it.
    supervisorChange: () => null,
    supervisorLines: () => [],
  };
}
