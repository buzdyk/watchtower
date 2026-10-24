import { z } from "zod";
import routing from "./jev-routing.json" with { type: "json" };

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

export function createJev(token: string, { fetch: doFetch = fetch, timeoutMs = 10_000 } = {}): JevPort {
  return {
    async routing(input, signal) {
      const res = await doFetch(JEV_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: JEV_MODEL,
          state: [routing.context, routingState(input)],
          questions: routing.questions,
        }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new JevError(`Jev: HTTP ${res.status}`, failureOf(res.status));
      // A failed read of the body (a timeout or a broken connection) is not caught: a later call can get an answer.
      const body = Response.safeParse(parseJson(await res.text()));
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
export const jevFromEnv = (env: Record<string, string | undefined>): JevPort | undefined =>
  env.JEV_API_TOKEN ? createJev(env.JEV_API_TOKEN) : undefined;
