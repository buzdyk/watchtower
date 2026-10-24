import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PendingHint } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { createHints } from "../src/hints.ts";
import { createJev, JEV_URL, type JevPort } from "../src/jev.ts";
import routing from "../src/jev-routing.json" with { type: "json" };
import { createRunner } from "../src/runner.ts";
import { fakeClient, fakeGitHub, fakeLinear, fakeWorktrees } from "./fakes.ts";

const pending = (over: Partial<PendingHint> = {}): PendingHint => ({
  sightingId: "si1",
  issue: "WT-30",
  title: "Show the hint",
  description: "Jev reads the sighting.",
  updatedAt: "2026-10-24T10:00:00.000Z",
  ...over,
});

// A Jev response, as the live API sends it.
const jevResponse = (dev: number, model = "jev-1.14.0") => ({
  model,
  answers: {
    next: { type: "choice", choice: dev >= 0.5 ? "dev" : "scoping", confidence: Math.max(dev, 1 - dev), probabilities: { scoping: 1 - dev, dev } },
  },
  usage: { input_tokens: 474, output_tokens: 33 },
});

function fakeFetch(respond: () => Response | Promise<Response>) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => respond());
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("jev", () => {
  it("asks the routing question over the title and the description, with the token", async () => {
    const fetch = fakeFetch(() => json(jevResponse(0.94)));
    const jev = createJev("secret", { fetch });

    expect(await jev.routing({ title: "Show the hint", description: "Jev reads the sighting." })).toEqual({
      model: "jev-latest@1.14.0",
      pDev: 0.94,
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(JEV_URL);
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({ authorization: "Bearer secret" });
    expect(JSON.parse(String(init?.body))).toEqual({
      model: "jev-latest",
      state: [routing.context, "Title: Show the hint\n\nDescription:\nJev reads the sighting."],
      questions: routing.questions,
    });
  });

  it("uses the routing schema of the WT-22 spike: one choice question, dev or scoping", () => {
    expect(routing.cases).toBe("routing-v3.1.jsonl");
    expect(routing.key).toBe("next");
    expect(routing.questions.next.type).toBe("choice");
    expect(Object.keys(routing.questions.next.criteria).sort()).toEqual(["dev", "scoping"]);
  });

  it("fails on an HTTP error and on an answer with no probability for dev", async () => {
    await expect(createJev("t", { fetch: fakeFetch(() => json({ error: "no" }, 401)) }).routing(pending())).rejects.toThrow("Jev: HTTP 401");
    const noDev = { model: "jev-1.14.0", answers: { next: { probabilities: { scoping: 1 } } } };
    await expect(createJev("t", { fetch: fakeFetch(() => json(noDev)) }).routing(pending())).rejects.toThrow("no probability for dev");
  });
});

// The git blob of nestscout spikes/wt-22-decision-classifier/schemas/v3/routing.json. A change to the
// copy must come from a change to that file.
const ROUTING_BLOB = "7f847151fc970191eb56ffba5a87c48d57ef2455";

describe("jev-routing.json", () => {
  it("is an exact copy of the routing schema of the spike", () => {
    const bytes = readFileSync(fileURLToPath(new URL("../src/jev-routing.json", import.meta.url)));
    const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    expect(blob).toBe(ROUTING_BLOB);
  });
});

describe("hints", () => {
  const jevWith = (routingFn: JevPort["routing"]) => ({ routing: vi.fn(routingFn) });

  it("asks Jev about each pending sighting and stores the hint for the updatedAt of its issue", async () => {
    const { fake, client } = fakeClient();
    fake.sightings.pendingHints.mockResolvedValue([pending(), pending({ sightingId: "si2", issue: "WT-31", title: "Wander", description: "" })]);
    const jev = jevWith(async ({ title }) => ({ model: "jev-latest@1.14.0", pDev: title === "Wander" ? 0.12 : 0.94 }));

    await createHints({ client, jev }).hint();

    expect(jev.routing.mock.calls.map(([input]) => [input.title, input.description])).toEqual([
      ["Show the hint", "Jev reads the sighting."],
      ["Wander", ""],
    ]);
    expect(fake.sightings.addHint.mock.calls).toEqual([
      ["si1", { forUpdatedAt: "2026-10-24T10:00:00.000Z", model: "jev-latest@1.14.0", pDev: 0.94 }],
      ["si2", { forUpdatedAt: "2026-10-24T10:00:00.000Z", model: "jev-latest@1.14.0", pDev: 0.12 }],
    ]);
  });

  it("stores no hint when Jev fails, goes on with the next sighting, and asks again on the next call", async () => {
    const { fake, client } = fakeClient();
    fake.sightings.pendingHints.mockResolvedValue([pending(), pending({ sightingId: "si2", issue: "WT-31" })]);
    const jev = jevWith(async () => ({ model: "jev-latest@1.14.0", pDev: 0.5 }));
    jev.routing.mockRejectedValueOnce(new Error("Jev: HTTP 503"));
    const logs: string[] = [];
    const hints = createHints({ client, jev, log: (m) => logs.push(m) });

    await hints.hint();
    expect(fake.sightings.addHint.mock.calls.map(([id]) => id)).toEqual(["si2"]);
    expect(logs).toEqual(["hint WT-30: Error: Jev: HTTP 503"]);

    fake.sightings.pendingHints.mockResolvedValue([pending()]);
    await hints.hint();
    expect(fake.sightings.addHint.mock.calls.map(([id]) => id)).toEqual(["si2", "si1"]);
  });
});

describe("serve", () => {
  function setup(jev?: JevPort) {
    const { fake, client } = fakeClient();
    const runner = createRunner({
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

  it("gives the pending sightings a hint on a tick", async () => {
    const jev = { routing: vi.fn(async () => ({ model: "jev-latest@1.14.0", pDev: 0.94 })) };
    const { fake, runner } = setup(jev);
    fake.sightings.pendingHints.mockResolvedValue([pending()]);
    await serveUntil(runner, () => fake.sightings.addHint.mock.calls.length > 0);
    expect(fake.sightings.addHint).toHaveBeenCalledWith("si1", {
      forUpdatedAt: "2026-10-24T10:00:00.000Z",
      model: "jev-latest@1.14.0",
      pDev: 0.94,
    });
  });

  it("asks Jev nothing and stores no hint without JEV_API_TOKEN", async () => {
    const { fake, runner } = setup(undefined);
    fake.sightings.pendingHints.mockResolvedValue([pending()]);
    await serveUntil(runner, () => fake.runs.claim.mock.calls.length >= 3);
    expect(fake.sightings.pendingHints).not.toHaveBeenCalled();
    expect(fake.sightings.addHint).not.toHaveBeenCalled();
  });

  it("tries a failed sighting again on a later tick", async () => {
    const jev = { routing: vi.fn(async () => ({ model: "jev-latest@1.14.0", pDev: 0.3 })) };
    jev.routing.mockRejectedValueOnce(new Error("Jev is down"));
    const { fake, runner } = setup(jev);
    fake.sightings.pendingHints.mockResolvedValue([pending()]);
    await serveUntil(runner, () => fake.sightings.addHint.mock.calls.length > 0);
    expect(jev.routing.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
