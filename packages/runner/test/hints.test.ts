import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PendingHint } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { createHints } from "../src/hints.ts";
import { createJev, JEV_URL, JevError, jevFromEnv, type JevPort } from "../src/jev.ts";
import routing from "../src/jev-routing.json" with { type: "json" };
import { createRunner } from "../src/runner.ts";
import { deferred, fakeClient, fakeGitHub, fakeLinear, fakeWorktrees, TEST_LEASE, memoryBundleFs, fakeProcesses } from "./fakes.ts";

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
    const jev = createJev("secret", { env: {}, fetch });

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

  it("uses the routing schema: one choice question, dev or scoping", () => {
    expect(routing.cases).toBe("routing-v3.1.jsonl");
    expect(routing.key).toBe("next");
    expect(routing.questions.next.type).toBe("choice");
    expect(Object.keys(routing.questions.next.criteria).sort()).toEqual(["dev", "scoping"]);
  });

  it("fails on an HTTP error and on an answer with no probability for dev", async () => {
    await expect(createJev("t", { env: {}, fetch: fakeFetch(() => json({ error: "no" }, 401)) }).routing(pending())).rejects.toThrow("Jev: HTTP 401");
    const noDev = { model: "jev-1.14.0", answers: { next: { probabilities: { scoping: 1 } } } };
    await expect(createJev("t", { env: {}, fetch: fakeFetch(() => json(noDev)) }).routing(pending())).rejects.toThrow("no probability for dev");
  });

  it("rejects a probability outside 0 to 1 as an answer that is not valid", async () => {
    const routing = createJev("t", { env: {}, fetch: fakeFetch(() => json(jevResponse(1.2))) }).routing(pending());
    await expect(routing).rejects.toMatchObject({ name: "JevError", failure: "rejected" });
    await expect(createJev("t", { env: {}, fetch: fakeFetch(() => json(jevResponse(-0.1))) }).routing(pending())).rejects.toThrow(JevError);
  });

  it.each([
    [401, "auth"],
    [403, "auth"],
    [400, "rejected"],
    [422, "rejected"],
    [408, "transient"],
    [429, "throttled"],
    [503, "transient"],
  ])("tells the failure of an HTTP %s: %s", async (status, failure) => {
    const routing = createJev("t", { env: {}, fetch: fakeFetch(() => json({ error: "no" }, status)) }).routing(pending());
    await expect(routing).rejects.toMatchObject({ failure, message: `Jev: HTTP ${status}` });
  });

  it("tells a body that is not JSON as an answer that is not valid", async () => {
    const fetch = fakeFetch(() => new Response("<html>", { status: 200 }));
    await expect(createJev("t", { env: {}, fetch }).routing(pending())).rejects.toMatchObject({ failure: "rejected" });
  });
});

describe("jevFromEnv", () => {
  it("gives no Jev port without JEV_API_TOKEN", () => {
    expect(jevFromEnv({})).toBeUndefined();
    expect(jevFromEnv({ JEV_API_TOKEN: "" })).toBeUndefined();
  });

  it("gives a Jev port with JEV_API_TOKEN", () => {
    expect(jevFromEnv({ JEV_API_TOKEN: "secret" })).toEqual({ routing: expect.any(Function), extraction: expect.any(Function), injection: expect.any(Function), handoff: expect.any(Function) });
  });
});

// The git blob of the source of the copy: the routing schema (v3) of the spike of the decision classifier (WT-22). That
// file is in another repo, not in this one. A change to the copy must come from a change to that file.
const ROUTING_BLOB = "7f847151fc970191eb56ffba5a87c48d57ef2455";

describe("jev-routing.json", () => {
  it("is an exact copy of the routing schema of the spike", () => {
    const bytes = readFileSync(fileURLToPath(new URL("../src/jev-routing.json", import.meta.url)));
    const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    expect(blob).toBe(ROUTING_BLOB);
  });
});

describe("hints", () => {
  const jevWith = (routingFn: JevPort["routing"]) => ({ injection: vi.fn(), handoff: vi.fn(), routing: vi.fn(routingFn), extraction: vi.fn() });

  it("asks Jev about each pending sighting and stores the hint for the updatedAt of its issue", async () => {
    const { fake, client } = fakeClient();
    fake.sightings.pendingHints.mockResolvedValue([pending(), pending({ sightingId: "si2", issue: "WT-31", title: "Wander", description: "" })]);
    const jev = jevWith(async ({ title }) => ({ model: "jev-latest@1.14.0", pDev: title === "Wander" ? 0.12 : 0.94 }));

    await createHints({ client, jev, branchFiles: async () => [] }).hint();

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
    const hints = createHints({ client, jev, branchFiles: async () => [], log: (m) => logs.push(m) });

    await hints.hint();
    expect(fake.sightings.addHint.mock.calls.map(([id]) => id)).toEqual(["si2"]);
    expect(logs).toEqual(["hint WT-30: Error: Jev: HTTP 503"]);

    fake.sightings.pendingHints.mockResolvedValue([pending()]);
    await hints.hint();
    expect(fake.sightings.addHint.mock.calls.map(([id]) => id)).toEqual(["si2", "si1"]);
  });

  it("stops the round on a 401 and logs it once", async () => {
    const { fake, client } = fakeClient();
    fake.sightings.pendingHints.mockResolvedValue([pending(), pending({ sightingId: "si2", issue: "WT-31" })]);
    const fetch = fakeFetch(() => json({ error: "bad token" }, 401));
    const logs: string[] = [];
    const hints = createHints({ client, jev: createJev("t", { env: {}, fetch }), branchFiles: async () => [], log: (m) => logs.push(m) });

    await hints.hint();
    await hints.hint();
    // One call for each round, not one for each sighting.
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(logs).toEqual(["hints: JevError: Jev: HTTP 401. The sightings and the extractions get no hint until Jev takes JEV_API_TOKEN."]);
    expect(fake.sightings.addHint).not.toHaveBeenCalled();
  });

  it("stops the round on a 429, and asks again on the next round", async () => {
    const { fake, client } = fakeClient();
    fake.sightings.pendingHints.mockResolvedValue([pending(), pending({ sightingId: "si2", issue: "WT-31" })]);
    const fetch = fakeFetch(() => json(jevResponse(0.94)));
    fetch.mockResolvedValueOnce(json({ error: "slow down" }, 429));
    const logs: string[] = [];
    const hints = createHints({ client, jev: createJev("t", { env: {}, fetch }), branchFiles: async () => [], log: (m) => logs.push(m) });

    await hints.hint();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(logs).toEqual(["hints: JevError: Jev: HTTP 429. The round stops."]);

    await hints.hint();
    expect(fake.sightings.addHint.mock.calls.map(([id]) => id)).toEqual(["si1", "si2"]);
  });

  it("logs the 429 once while Jev throttles, and again after an answer", async () => {
    const { fake, client } = fakeClient();
    fake.sightings.pendingHints.mockResolvedValue([pending()]);
    const fetch = fakeFetch(() => json(jevResponse(0.94)));
    fetch.mockResolvedValueOnce(json({ error: "slow down" }, 429)).mockResolvedValueOnce(json({ error: "slow down" }, 429));
    const logs: string[] = [];
    const hints = createHints({ client, jev: createJev("t", { env: {}, fetch }), branchFiles: async () => [], log: (m) => logs.push(m) });

    await hints.hint();
    await hints.hint();
    expect(logs).toEqual(["hints: JevError: Jev: HTTP 429. The round stops."]);

    // An answer resets the flag, so the next 429 logs again.
    await hints.hint();
    expect(fake.sightings.addHint.mock.calls.map(([id]) => id)).toEqual(["si1"]);
    fetch.mockResolvedValueOnce(json({ error: "slow down" }, 429));
    await hints.hint();
    expect(logs).toEqual(["hints: JevError: Jev: HTTP 429. The round stops.", "hints: JevError: Jev: HTTP 429. The round stops."]);
  });

  it("does not ask Jev again about a sighting it refused with a 4xx until the issue changes", async () => {
    const { fake, client } = fakeClient();
    fake.sightings.pendingHints.mockResolvedValue([pending(), pending({ sightingId: "si2", issue: "WT-31", title: "Refused" })]);
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      String(init?.body).includes("Refused") ? json({ error: "too long" }, 400) : json(jevResponse(0.94)),
    );
    const titles = () => fetch.mock.calls.map(([, init]) => (String(init?.body).includes("Refused") ? "Refused" : "other"));
    const logs: string[] = [];
    const hints = createHints({ client, jev: createJev("t", { env: {}, fetch }), branchFiles: async () => [], log: (m) => logs.push(m) });

    for (let i = 0; i < 3; i++) {
      await hints.hint();
      // The API lists si1 as not pending after its hint.
      fake.sightings.pendingHints.mockResolvedValue([pending({ sightingId: "si2", issue: "WT-31", title: "Refused" })]);
    }
    expect(titles().filter((t) => t === "Refused")).toHaveLength(1);
    expect(fake.sightings.addHint.mock.calls.map(([id]) => id)).toEqual(["si1"]);
    expect(logs).toEqual(["hint WT-31: JevError: Jev: HTTP 400"]);

    fake.sightings.pendingHints.mockResolvedValue([
      pending({ sightingId: "si2", issue: "WT-31", title: "Refused", updatedAt: "2026-10-24T11:00:00.000Z" }),
    ]);
    await hints.hint();
    expect(titles().filter((t) => t === "Refused")).toHaveLength(2);
  });

  it("asks Jev again on the next round when the body of the answer fails to read", async () => {
    const { fake, client } = fakeClient();
    fake.sightings.pendingHints.mockResolvedValue([pending()]);
    const fetch = fakeFetch(() => json(jevResponse(0.94)));
    // The headers arrive, then the connection breaks, as when the timeout fires during the body.
    fetch.mockResolvedValueOnce(new Response(new ReadableStream({ start: (c) => c.error(new Error("connection reset")) }), { status: 200 }));
    const logs: string[] = [];
    const hints = createHints({ client, jev: createJev("t", { env: {}, fetch }), branchFiles: async () => [], log: (m) => logs.push(m) });

    await hints.hint();
    expect(logs).toEqual(["hint WT-30: Error: connection reset"]);
    await hints.hint();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fake.sightings.addHint.mock.calls.map(([id]) => id)).toEqual(["si1"]);
  });

  it("does not ask Jev again about a sighting with an answer that is not valid", async () => {
    const { fake, client } = fakeClient();
    fake.sightings.pendingHints.mockResolvedValue([pending()]);
    const fetch = fakeFetch(() => json(jevResponse(1.2)));
    const hints = createHints({ client, jev: createJev("t", { env: {}, fetch }), branchFiles: async () => [], log: () => {} });

    await hints.hint();
    await hints.hint();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fake.sightings.addHint).not.toHaveBeenCalled();
  });
});

describe("serve", () => {
  function setup(jev?: JevPort) {
    const { fake, client } = fakeClient();
    const logs: string[] = [];
    const runner = createRunner({
      processes: fakeProcesses(),
      team: "WT",
      bundleFs: memoryBundleFs(),
      lease: TEST_LEASE,
      client,
      query: () => (async function* () {})(),
      linear: fakeLinear(),
      github: fakeGitHub(),
      worktrees: fakeWorktrees(),
      pollMs: 1,
      hintMs: 0,
      jev,
      log: (m) => logs.push(m),
    });
    return { fake, runner, logs };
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
    const jev = { injection: vi.fn(), handoff: vi.fn(), routing: vi.fn(async () => ({ model: "jev-latest@1.14.0", pDev: 0.94 })), extraction: vi.fn() };
    const { fake, runner } = setup(jev);
    fake.sightings.pendingHints.mockResolvedValue([pending()]);
    await serveUntil(runner, () => fake.sightings.addHint.mock.calls.length > 0);
    expect(fake.sightings.addHint).toHaveBeenCalledWith("si1", {
      forUpdatedAt: "2026-10-24T10:00:00.000Z",
      model: "jev-latest@1.14.0",
      pDev: 0.94,
    });
  });

  it("asks Jev nothing and stores no hint without a Jev port", async () => {
    const { fake, runner } = setup(undefined);
    fake.sightings.pendingHints.mockResolvedValue([pending()]);
    await serveUntil(runner, () => fake.runs.claim.mock.calls.length >= 3);
    expect(fake.sightings.pendingHints).not.toHaveBeenCalled();
    expect(fake.sightings.addHint).not.toHaveBeenCalled();
  });

  it("stop does not wait for a hung Jev call", async () => {
    const hang = deferred();
    const jev = {
      routing: vi.fn(async (_input: unknown, _signal?: AbortSignal) => {
        await hang.promise;
        return { model: "jev-latest@1.14.0", pDev: 0.94 };
      }),
      extraction: vi.fn(),
      handoff: vi.fn(),
      injection: vi.fn(),
    };
    const { fake, runner, logs } = setup(jev);
    fake.sightings.pendingHints.mockResolvedValue([pending()]);
    const stop = new AbortController();
    const serving = runner.serve(stop.signal);
    await vi.waitFor(() => expect(jev.routing).toHaveBeenCalledTimes(1));
    expect(jev.routing.mock.calls[0]![1]?.aborted).toBe(false);
    stop.abort();
    await serving;

    await runner.stop();
    expect(jev.routing.mock.calls[0]![1]?.aborted).toBe(true);
    hang.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.sightings.addHint).not.toHaveBeenCalled();
    expect(logs.filter((m) => m.startsWith("hint"))).toEqual([]);
  });

  it("tries a failed sighting again on a later tick", async () => {
    const jev = { injection: vi.fn(), handoff: vi.fn(), routing: vi.fn(async () => ({ model: "jev-latest@1.14.0", pDev: 0.3 })), extraction: vi.fn() };
    jev.routing.mockRejectedValueOnce(new Error("Jev is down"));
    const { fake, runner } = setup(jev);
    fake.sightings.pendingHints.mockResolvedValue([pending()]);
    await serveUntil(runner, () => fake.sightings.addHint.mock.calls.length > 0);
    expect(jev.routing.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
