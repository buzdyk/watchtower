import { z } from "zod";
import routing from "./jev-routing.json" with { type: "json" };
import { masked } from "./session-env.ts";

// Jev (TypeSafe) is a judgment model: it gets a state and typed questions, and it gives
// probabilities. The routing schema is a copy of schemas/v3/routing.json of the WT-22 spike.

export const JEV_URL = "https://api.typesafe.ai/v1/systemone";
export const JEV_MODEL = "jev-latest";

export type RoutingInput = { title: string; description: string };
// model: the requested model and the version that answered, for example "jev-latest@1.14.0".
export type RoutingAnswer = { model: string; pDev: number };

export type JevPort = { routing(input: RoutingInput, signal?: AbortSignal): Promise<RoutingAnswer> };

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
  // One request path for each Jev call. kind: "routing", "extraction" (WT-440), "eval" (WT-400).
  // A new call names its text in ADR 0015.
  const request = async (kind: string, parts: string[], questions: unknown, signal?: AbortSignal): Promise<unknown> => {
    const { state, redactions } = jevState(parts, env);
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

  return {
    async routing(input, signal) {
      const body = Response.safeParse(await request("routing", [routing.context, routingState(input)], routing.questions, signal));
      if (!body.success) throw new JevError(`Jev: the answer is not valid: ${z.prettifyError(body.error)}`, "rejected");
      const pDev = body.data.answers[routing.key]?.probabilities.dev;
      if (pDev === undefined) throw new JevError(`Jev: no probability for dev in the answer to ${routing.key}`, "rejected");
      return { model: `${JEV_MODEL}@${body.data.model.replace(/^jev-/, "")}`, pDev };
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

// The Jev port when the env has JEV_API_TOKEN. Without the token, the sightings get no hint.
export const jevFromEnv = (env: NodeJS.ProcessEnv, log?: (message: string) => void): JevPort | undefined =>
  env.JEV_API_TOKEN ? createJev(env.JEV_API_TOKEN, { env, log }) : undefined;
