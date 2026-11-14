import { ApiRequestError, createClient, LIVE_GET_TIMEOUT_MS } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { createToolset, LIVE_GET_MAX } from "../src/tools.ts";
import { fakeClient } from "./fakes.ts";

function setup(kind: Parameters<typeof createToolset>[0]["kind"], issue: string | null = "WT-12") {
  const { fake, client } = fakeClient();
  const toolset = createToolset({ client, runId: "run1", watchId: "w1", issue, kind });
  const find = (name: string) => toolset.tools.find((t) => t.name === name);
  const call = (name: string, args: Record<string, unknown>, extra: unknown = {}) => find(name)!.handler(args, extra);
  const json = (res: Awaited<ReturnType<typeof call>>) => JSON.parse((res.content[0] as { text: string }).text);
  return { fake, toolset, find, call, json };
}

// ADR 0024: an agent records a check that needs main with record_check, and a check run gives its results.
describe("record_check", () => {
  it.each(["implementation", "scoping", "handoff", "merge", "answer", null] as const)(
    "is a tool of a %s run, and records a waiting check with the run ID and the tool call ID of the runner",
    async (kind) => {
      const { fake, find, call, json } = setup(kind);
      expect(Object.keys(find("record_check")!.inputSchema)).toEqual(["title", "body"]);
      const res = await call(
        "record_check",
        { title: "The Asks page lists the asks", body: "GET /asks gives 200.", runId: "evil", toolCallId: "evil" },
        { _meta: { "claudecode/toolUseId": "toolu_3" } },
      );
      expect(res.isError).toBeUndefined();
      expect(fake.checks.record).toHaveBeenCalledWith({
        runId: "run1",
        title: "The Asks page lists the asks",
        body: "GET /asks gives 200.",
        toolCallId: "toolu_3",
      });
      expect(json(res)).toEqual({ checkId: "c1", status: "waiting" });
    },
  );

  it("does not pause the run, and refuses a check with no body without a request", async () => {
    const { fake, toolset, call } = setup("implementation");
    const res = await call("record_check", { title: "A check", body: " " });
    expect(res.isError).toBe(true);
    expect(fake.checks.record).not.toHaveBeenCalled();
    expect(toolset.asked()).toBe(false);
  });

  it("is not a tool of a chat, which has no record_ask either (ADR 0038)", () => {
    const { find } = setup("chat", null);
    expect(find("record_check")).toBeUndefined();
    expect(find("record_check_result")).toBeUndefined();
    expect(find("record_ask")).toBeUndefined();
  });

  it("is not a tool of a run whose target repo is not the repo of Watch Tower (WT-656)", () => {
    const { client } = fakeClient();
    const toolset = createToolset({ client, runId: "run1", watchId: "w1", issue: "WT-12", kind: "implementation", checks: false });
    const names = toolset.tools.map((t) => t.name);
    expect(names).not.toContain("record_check");
    expect(names).toContain("record_ask");
  });

  it("gives a 409 of the api back to the agent as a tool error", async () => {
    const { fake, call } = setup("implementation");
    fake.checks.record.mockRejectedValueOnce(new ApiRequestError(409, { error: "the watch is done" }));
    const res = await call("record_check", { title: "A check", body: "GET /asks gives 200." });
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain("the watch is done");
  });
});

describe("the tools of a check run", () => {
  it("are only ask_question, record_extraction, record_ask, record_check_result and live_get", () => {
    const { toolset } = setup("check", null);
    expect(toolset.tools.map((t) => t.name)).toEqual(["ask_question", "record_extraction", "record_ask", "record_check_result", "live_get"]);
  });

  it.each(["passed", "failed", "needs-user"] as const)("record_check_result sends %s with the run ID of the runner", async (result) => {
    const { fake, find, call, json } = setup("check", null);
    expect(Object.keys(find("record_check_result")!.inputSchema)).toEqual(["checkId", "result", "body", "url", "urlLabel"]);
    const res = await call("record_check_result", { checkId: "c1", result, body: "GET /asks gave 200.", runId: "evil" });
    expect(res.isError).toBeUndefined();
    expect(fake.checks.result).toHaveBeenCalledWith("c1", { runId: "run1", result, body: "GET /asks gave 200." });
    expect(json(res)).toEqual({ checkId: "c1", status: result });
  });

  it("record_check_result sends the url and the label of the page of the action of a needs-user result", async () => {
    const { fake, call } = setup("check", null);
    const url = "https://github.com/buzdyk/watchtower/releases/tag/v1";
    const res = await call("record_check_result", { checkId: "c1", result: "needs-user", body: "Open the release.", url, urlLabel: "Release v1" });
    expect(res.isError).toBeUndefined();
    expect(fake.checks.result).toHaveBeenCalledWith("c1", { runId: "run1", result: "needs-user", body: "Open the release.", url, urlLabel: "Release v1" });
  });

  it("record_check_result refuses a javascript: url and a label without a url, without a request", async () => {
    const { fake, call } = setup("check", null);
    for (const args of [
      { checkId: "c1", result: "needs-user", body: "x", url: "javascript:alert(1)" },
      { checkId: "c1", result: "needs-user", body: "x", urlLabel: "Release v1" },
    ]) {
      expect((await call("record_check_result", args)).isError).toBe(true);
    }
    expect(fake.checks.result).not.toHaveBeenCalled();
  });

  it("record_check_result refuses another result without a request, and gives the 409 of a second result back", async () => {
    const { fake, call } = setup("check", null);
    expect((await call("record_check_result", { checkId: "c1", result: "skipped", body: "x" })).isError).toBe(true);
    expect(fake.checks.result).not.toHaveBeenCalled();
    fake.checks.result.mockRejectedValueOnce(new ApiRequestError(409, { error: "the check is already passed" }));
    const res = await call("record_check_result", { checkId: "c1", result: "failed", body: "No." });
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain("the check is already passed");
  });

  it("live_get sends a GET on the path to the api, and gives the body", async () => {
    const { fake, call, json } = setup("check", null);
    fake.live.get.mockResolvedValueOnce([{ id: "r1" }]);
    const res = await call("live_get", { path: "/releases" });
    expect(res.isError).toBeUndefined();
    expect(fake.live.get).toHaveBeenCalledWith("/releases");
    expect(json(res)).toEqual([{ id: "r1" }]);
  });

  it("live_get refuses a path that is not a path of the api, and the feed of /events that does not end, without a request", async () => {
    const { fake, call } = setup("check", null);
    for (const path of ["releases", "//evil.example/x", "https://evil.example/x", "@evil.example/x", "/events", "/events?x=1", "/events/x", "/./events", "/%2e/events", "/x/../events", "/%65vents", "/\\events", "/ev\tents", "/e\nvents", "/events ", "/.\t/events"]) {
      expect((await call("live_get", { path })).isError, path).toBe(true);
    }
    expect(fake.live.get).not.toHaveBeenCalled();
  });

  it("live_get cuts a long body", async () => {
    const { fake, call } = setup("check", null);
    fake.live.get.mockResolvedValueOnce({ text: "x".repeat(LIVE_GET_MAX * 2) });
    const text = JSON.parse(((await call("live_get", { path: "/asks" })).content[0] as { text: string }).text) as string;
    expect(text.length).toBeLessThan(LIVE_GET_MAX + 100);
    expect(text).toContain(`[cut at ${LIVE_GET_MAX} characters]`);
  });

  it("the client sends live.get as a GET with the token on the api, and refuses a path that leaves it", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const client = createClient({ baseUrl: "http://api.test/", token: "t", fetch: fetch as typeof globalThis.fetch });
    expect(await client.live.get("/health")).toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledWith("http://api.test/health", expect.objectContaining({ method: "GET", headers: { authorization: "Bearer t" } }));
    expect(() => client.live.get("//evil.example")).toThrow("not a path of the api");
    expect(() => client.live.get("@evil.example/x")).toThrow("not a path of the api");
  });

  it("the client stops live.get after LIVE_GET_TIMEOUT_MS, and refuses the feed of /events", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response("[]", { status: 200 }));
    const client = createClient({ baseUrl: "http://api.test", fetch: fetch as typeof globalThis.fetch });
    const timeout = vi.spyOn(AbortSignal, "timeout");
    expect(await client.live.get("/eventsx")).toEqual([]);
    expect(timeout).toHaveBeenCalledWith(LIVE_GET_TIMEOUT_MS);
    expect(fetch.mock.calls[0]![1]!.signal).toBe(timeout.mock.results[0]!.value);
    timeout.mockRestore();
    for (const path of ["/events", "/events?since=1", "/events/x", "/events#x", "/./events", "/%2e/events", "/x/../events", "/%65vents", "/ev\tents", "/e\nvents", "/events ", "/.\t/events"]) {
      expect(() => client.live.get(path), path).toThrow("not a path of the api");
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
