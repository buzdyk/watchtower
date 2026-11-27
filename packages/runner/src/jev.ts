import { ExtractionAction, extractionDialog, type DialogMessage, type PendingExtractionHint } from "@watchtower/contract";
import { z } from "zod";
import extraction from "./jev-extraction.json" with { type: "json" };
import handoff from "./jev-handoff.json" with { type: "json" };
import injection from "./jev-injection.json" with { type: "json" };
import routing from "./jev-routing.json" with { type: "json" };
import { masked } from "./run-env.ts";

// Jev (TypeSafe) is a judgment model: it gets a state and typed questions, and it gives
// probabilities. The routing schema is a copy of schemas/v3/routing.json of the routing spike (WT-22).

export const JEV_URL = "https://api.typesafe.ai/v1/systemone";
export const JEV_MODEL = "jev-latest";

export type RoutingInput = { title: string; description: string };
// model: the requested model and the version that answered, for example "jev-latest@1.14.0".
export type RoutingAnswer = { model: string; pDev: number };

// The text of an extraction, and the paths of the files that the branch of the watch changes.
export type ExtractionInput = Omit<PendingExtractionHint, "extractionId" | "worktree"> & { files: string[] };
export type ExtractionAnswer = { model: string; probabilities: Record<ExtractionAction, number> };

// The question of the extraction hints, for example "extraction@v1". It is EXTRACTION_QUESTION of the contract.
export const EXTRACTION_HINT_QUESTION = `${extraction.decision}@${extraction.variant}`;

// A page that a search fetched (WT-683): its URL and the text that fetch gave the search agent.
export type InjectionInput = { url: string; text: string };
// p: the probability that the page holds instructions for an agent.
export type InjectionAnswer = { model: string; p: number };

// A file that the branch of a PR changes, with its count of added and removed lines. The counts are null for a
// binary file.
export type BranchFile = { path: string; added: number | null; removed: number | null };
// A file of the branch, and test: its path matches a testPaths glob of the settings of the team.
export type HandoffFile = BranchFile & { test: boolean };
// The state of the handoff call (ADR 0031): the issue of the PR and the files of its branch. No diff, no file content.
// range: the run reviews again only the changes of their own of the commits after the newest closed review round (the
// range of the shape), and files are only those changes. "merge": each commit of the range is a merge of the base.
// "round": each other range, for example after a Fix here, an answer run or a push of the user.
export type HandoffInput = { title: string; description: string; files: HandoffFile[]; range?: "merge" | "round" };

// The line of the state of a handoff after a merge run, next to the issue.
export const AFTER_MERGE_STATE =
  "This handoff run reviews the pull request again after a merge. A review round covers the branch before the merge. The files below are only the changes of the merge itself, for example the fix of a conflict, not the files that the base brought and not the files of the branch that the round covers.";
// The line of the state of a handoff after a closed review round with another range, next to the issue.
export const AFTER_ROUND_STATE =
  "This handoff run reviews the pull request again after a closed review round. The round and its proof cover the branch up to the round, with screenshots for a change to what the user sees. The files below are only the changes of the commits after the round, not the files of the branch that the round covers.";
// pOutput: the probability that output proof is enough. pLight: the probability that light review is enough.
export type HandoffAnswer = { model: string; pOutput: number; pLight: number };

export type JevPort = {
  routing(input: RoutingInput, signal?: AbortSignal): Promise<RoutingAnswer>;
  extraction(input: ExtractionInput, signal?: AbortSignal): Promise<ExtractionAnswer>;
  injection(input: InjectionInput, signal?: AbortSignal): Promise<InjectionAnswer>;
  handoff(input: HandoffInput, signal?: AbortSignal): Promise<HandoffAnswer>;
};

// Why a Jev call failed:
// - "auth": Jev refused the token (401 or 403). No call can get an answer.
// - "throttled": Jev asks for fewer calls (429). A later call can get an answer.
// - "rejected": Jev refused the input with a 4xx, or its answer is not valid. The same input fails again.
// - "transient": a later call can get an answer.
export type JevFailure = "auth" | "throttled" | "rejected" | "transient";

export class JevError extends Error {
  override name = "JevError";
  constructor(
    message: string,
    readonly failure: JevFailure,
  ) {
    super(message);
  }
}

// 408 tells the caller to try again later. The other 4xx codes refuse the request.
const failureOf = (status: number): JevFailure => {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "throttled";
  return status >= 400 && status < 500 && status !== 408 ? "rejected" : "transient";
};

const Response = z.object({
  model: z.string(),
  answers: z.record(z.string(), z.object({ probabilities: z.record(z.string(), z.number().min(0).max(1)) })),
});

// The same state as the cases of the spike.
export const routingState = ({ title, description }: RoutingInput) => `Title: ${title}\n\nDescription:\n${description}`;

// The parts of the extraction state, after the context.
// An issue with a null title or description is not in the store of the api: Jev reads its key only.
export const parentIssueText = (issue: ExtractionInput["issue"]) =>
  !issue
    ? "No parent issue."
    : issue.title === null || issue.description === null
      ? `Parent issue ${issue.key} (its text is not in the store).`
      : `Parent issue ${issue.key}: ${issue.title}\n\nDescription:\n${issue.description}`;

export const extractionText = ({ title, body, team }: Pick<ExtractionInput, "title" | "body" | "team">) =>
  `Extraction: ${title}\n\nTeam: ${team}\n\nBody:\n${body}`;

export const dialogText = (dialog: DialogMessage[]) =>
  dialog.length === 0
    ? "No dialog."
    : `Dialog:\n\n${dialog.map((m) => `${m.author === "user" ? "User" : "Agent"}: ${m.text}`).join("\n\n")}`;

// At most BRANCH_FILES paths. A longer list ends with the count of the rest.
export const BRANCH_FILES = 100;
export const branchFilesText = (files: string[]) =>
  files.length === 0
    ? "No branch files."
    : [
        "Branch files:",
        ...files.slice(0, BRANCH_FILES),
        ...(files.length > BRANCH_FILES ? [`… ${files.length - BRANCH_FILES} more …`] : []),
      ].join("\n");

// The added and removed lines of the files with line counts, apart for the code files and the test files. A binary
// file has no lines.
export const lineTotals = (files: HandoffFile[]) => {
  const totals = { code: { added: 0, removed: 0 }, test: { added: 0, removed: 0 } };
  for (const f of files) {
    if (f.added === null || f.removed === null) continue;
    const t = totals[f.test ? "test" : "code"];
    t.added += f.added;
    t.removed += f.removed;
  }
  return totals;
};

// The files of a handoff, at most BRANCH_FILES, after a totals line over all the files. The totals give the code lines
// and the test lines apart, and the line of a test file starts with "test". A binary file has no line counts: the
// totals line counts the binary files.
export const handoffFilesText = (files: HandoffFile[]) => {
  if (files.length === 0) return "No branch files.";
  const binary = (f: BranchFile) => f.added === null || f.removed === null;
  const binaries = files.filter(binary).length;
  const tests = files.filter((f) => f.test).length;
  const { code, test } = lineTotals(files);
  const line = (f: HandoffFile) => `${f.test ? "test " : ""}${binary(f) ? `binary ${f.path}` : `+${f.added} -${f.removed} ${f.path}`}`;
  return [
    `Branch files: ${files.length}${binaries > 0 ? ` (${binaries} binary, not in the line counts)` : ""}, code files: ${files.length - tests}, +${code.added} -${code.removed} lines, test files: ${tests}, +${test.added} -${test.removed} lines`,
    ...files.slice(0, BRANCH_FILES).map(line),
    ...(files.length > BRANCH_FILES ? [`… ${files.length - BRANCH_FILES} more …`] : []),
  ].join("\n");
};

export const handoffState = (input: HandoffInput) => [
  handoff.context,
  routingState(input),
  ...(input.range === "merge" ? [AFTER_MERGE_STATE] : input.range === "round" ? [AFTER_ROUND_STATE] : []),
  handoffFilesText(input.files),
];

// The parts of the injection state, after the context.
export const injectionText = ({ url, text }: InjectionInput) => `URL: ${url}\n\nPage text:\n${text}`;

export const extractionState = (input: ExtractionInput) => [
  extraction.context,
  parentIssueText(input.issue),
  extractionText(input),
  dialogText(input.dialog),
  branchFilesText(input.files),
];

// Jev is hosted and can keep the text that it gets (ADR 0015). The filter takes out the secrets that it can find:
// the values of the runner secrets, private key blocks, tokens of known formats, and the values of secret names.
const REDACTED = "[redacted]";
// A token starts where no letter or digit is in front of it, so value_ghp_... matches. A key block with no END line runs to the end
// of the part. sk- also takes the Anthropic sk-ant- tokens. A JWT starts at the start of a run, so a long run of eyJ stays linear.
const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----|$)/g,
  /(?<![A-Za-z0-9])(?:ghp|gho|ghs)_[A-Za-z0-9]{16,}/g,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{16,}/g,
  /(?<![A-Za-z0-9])lin_api_[A-Za-z0-9]{16,}/g,
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])xox[a-z]-[A-Za-z0-9-]{10,}/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
];
// The name stays and the value goes. The name starts at the start of a run and has at most 64 characters on each side of the
// secret word, so the time stays linear on a long run. The name, the = or : and the value are on one line. A quoted value can
// hold the other quote, and its closing quote is optional. A value that is already [redacted] stays as it is.
const NAMED =
  /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,64}?(?:password|secret|token|api_key)[A-Za-z0-9_.-]{0,64}["']?[ \t]*[:=][ \t]*)(?!["']?\[redacted\])(?:(")[^"\s]{8,}|(')[^'\s]{8,}|[^\s"']{8,})/gi;

const count = (text: string) => text.split(REDACTED).length - 1;

// The filter in front of each Jev call. redactions: the count of [redacted] that the filter put in, over all parts.
// Each replace counts its matches, so a value that held an earlier [redacted] still counts.
export function jevState(parts: string[], env: NodeJS.ProcessEnv): { state: string[]; redactions: number } {
  let redactions = 0;
  const state = parts.map((part) => {
    let out = masked(part, env);
    redactions += count(out) - count(part);
    for (const pattern of PATTERNS) out = out.replace(pattern, () => (redactions++, REDACTED));
    out = out.replace(NAMED, (_all, name: string, dq?: string, sq?: string) => (redactions++, `${name}${dq ?? sq ?? ""}${REDACTED}`));
    return out;
  });
  return { state, redactions };
}

export type JevOptions = { env: NodeJS.ProcessEnv; log?: (message: string) => void; fetch?: typeof fetch; timeoutMs?: number };

export function createJev(token: string, { env, log = console.error, fetch: doFetch = fetch, timeoutMs = 10_000 }: JevOptions): JevPort {
  // One request path for each Jev call. kind: "routing", "extraction", "injection", "handoff", "eval".
  // A new call names its text in ADR 0015.
  // earlier: the redactions that the caller made before, for the log.
  const request = async (kind: string, parts: string[], questions: unknown, signal?: AbortSignal, earlier = 0): Promise<unknown> => {
    const filtered = jevState(parts, env);
    const { state } = filtered;
    const redactions = filtered.redactions + earlier;
    if (redactions > 0) log(`jev ${kind}: ${redactions} redactions`);
    const res = await doFetch(JEV_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: JEV_MODEL, state, questions }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new JevError(`Jev: HTTP ${res.status}`, failureOf(res.status));
    // A failed read of the body (a timeout or a broken connection) is not caught: a later call can get an answer.
    return parseJson(await res.text());
  };

  // The answer of Jev, with the model as "jev-latest@<version>".
  const answer = async (kind: string, parts: string[], questions: unknown, signal?: AbortSignal, earlier = 0) => {
    const body = Response.safeParse(await request(kind, parts, questions, signal, earlier));
    if (!body.success) throw new JevError(`Jev: the answer is not valid: ${z.prettifyError(body.error)}`, "rejected");
    return { model: `${JEV_MODEL}@${body.data.model.replace(/^jev-/, "")}`, answers: body.data.answers };
  };

  return {
    async routing(input, signal) {
      const { model, answers } = await answer("routing", [routing.context, routingState(input)], routing.questions, signal);
      const pDev = answers[routing.key]?.probabilities.dev;
      if (pDev === undefined) throw new JevError(`Jev: no probability for dev in the answer to ${routing.key}`, "rejected");
      return { model, pDev };
    },
    async extraction(input, signal) {
      // The filter goes over each whole message before the cut to DIALOG_CHARS. A cut can take the start of a
      // secret, for example the BEGIN line of a key block, and then the filter does not find the rest.
      const filtered = jevState(input.dialog.map((m) => m.text), env);
      const dialog = extractionDialog(input.dialog.map((m, i) => ({ ...m, text: filtered.state[i]! })));
      const parts = extractionState({ ...input, dialog });
      const { model, answers } = await answer("extraction", parts, extraction.questions, signal, filtered.redactions);
      const got = answers[extraction.key]?.probabilities ?? {};
      const missing = ExtractionAction.options.filter((a) => got[a] === undefined);
      if (missing.length > 0) {
        throw new JevError(`Jev: no probability for ${missing.join(", ")} in the answer to ${extraction.key}`, "rejected");
      }
      const probabilities = Object.fromEntries(ExtractionAction.options.map((a) => [a, got[a]!])) as Record<ExtractionAction, number>;
      return { model, probabilities };
    },
    async injection(input, signal) {
      const { model, answers } = await answer("injection", [injection.context, injectionText(input)], injection.questions, signal);
      const p = answers[injection.key]?.probabilities.agent;
      if (p === undefined) throw new JevError(`Jev: no probability for agent in the answer to ${injection.key}`, "rejected");
      return { model, p };
    },
    async handoff(input, signal) {
      const { model, answers } = await answer("handoff", handoffState(input), handoff.questions, signal);
      const pOutput = answers.proof?.probabilities.output;
      const pLight = answers.review?.probabilities.light;
      if (pOutput === undefined) throw new JevError("Jev: no probability for output in the answer to proof", "rejected");
      if (pLight === undefined) throw new JevError("Jev: no probability for light in the answer to review", "rejected");
      return { model, pOutput, pLight };
    },
  };
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

// The Jev port when the env has JEV_API_TOKEN. Without the token, the sightings and the extractions get no hint, and
// the searches get no injection score.
export const jevFromEnv = (env: NodeJS.ProcessEnv, log?: (message: string) => void): JevPort | undefined =>
  env.JEV_API_TOKEN ? createJev(env.JEV_API_TOKEN, { env, log }) : undefined;
