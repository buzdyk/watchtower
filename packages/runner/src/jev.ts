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

const Response = z.object({
  model: z.string(),
  answers: z.record(z.string(), z.object({ probabilities: z.record(z.string(), z.number()) })),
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
      if (!res.ok) throw new Error(`Jev: HTTP ${res.status}`);
      const body = Response.parse(await res.json());
      const pDev = body.answers[routing.key]?.probabilities.dev;
      if (pDev === undefined) throw new Error(`Jev: no probability for dev in the answer to ${routing.key}`);
      return { model: `${JEV_MODEL}@${body.model.replace(/^jev-/, "")}`, pDev };
    },
  };
}
