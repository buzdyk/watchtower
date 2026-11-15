import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { ApiRequestError, type PendingChatTitle } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import type { QueryFn } from "../src/runner.ts";
import { createSyncJob } from "../src/sync-job.ts";
import type { TeamClient } from "../src/team.ts";
import { createTitles, TITLE_LIMIT, TITLE_MODEL, titleOf } from "../src/title.ts";
import type { LinearPort } from "../src/linear.ts";
import { assistant, deferred, modelUsage, result } from "./fakes.ts";

const at = new Date("2026-11-15T12:00:00.000Z");

const pending = (over: Partial<PendingChatTitle> = {}): PendingChatTitle => ({
  chatId: "c1",
  runId: "r1",
  requestedAt: null,
  prompt: "Why does the sync stop?",
  replies: ["The cursor is old.", "I reset it."],
  ...over,
});

// A fake client: the pending list of each round, and the posts of the titles and the usage.
function fakeTitleClient(rounds: PendingChatTitle[][]) {
  const client = {
    chats: {
      pendingTitles: vi.fn(async (_params?: { limit?: number }) => rounds.shift() ?? []),
      setTitle: vi.fn(async (_id: string, _input: { title: string; model: string; requestedAt: string | null }) => ({})),
    },
    runs: { addUsage: vi.fn(async (_runId: string, _input: unknown) => ({})) },
  };
  return { client, team: client as unknown as TeamClient };
}

// A fake query: each call gives the messages of the next answer. An answer that is an Error throws.
function fakeQuery(answers: (SDKMessage[] | Error | ((signal: AbortSignal) => AsyncGenerator<SDKMessage>))[]) {
  const calls: { prompt: string; options: Options }[] = [];
  const query: QueryFn = (params) => {
    calls.push(params);
    const answer = answers.shift() ?? [];
    if (typeof answer === "function") return answer(params.options.abortController!.signal);
    return (async function* () {
      if (answer instanceof Error) throw answer;
      yield* answer;
    })();
  };
  return { query, calls };
}

const text = (t: string, usage = { [TITLE_MODEL]: modelUsage() }) => [assistant([{ type: "text", text: t }]), result({ result: t, modelUsage: usage })];
const limitHit = (): SDKMessage[] => [
  { type: "assistant", message: { content: [] }, parent_tool_use_id: null, error: "rate_limit", session_id: "sdk-1" } as unknown as SDKMessage,
  result({ subtype: "error_during_execution", is_error: true, modelUsage: {} }),
];
const authFailed = (): SDKMessage[] => [
  { type: "assistant", message: { content: [] }, parent_tool_use_id: null, error: "authentication_failed", session_id: "sdk-1" } as unknown as SDKMessage,
  result({ subtype: "success", is_error: true, result: "Invalid API key", modelUsage: {} }),
];

function titlesOf(rounds: PendingChatTitle[][], answers: Parameters<typeof fakeQuery>[0]) {
  const { client, team } = fakeTitleClient(rounds);
  const { query, calls } = fakeQuery(answers);
  const log = vi.fn();
  const titles = createTitles({ client: team, query, env: { LINEAR_TOKEN: "k", WATCHTOWER_API_URL: "http://api" }, now: () => at, log });
  return { titles, client, calls, log };
}

describe("createTitles", () => {
  it("lists 10 pending chats of the team, then makes one query for each chat in order", async () => {
    const { titles, client, calls } = titlesOf([[pending({ chatId: "c1", prompt: "first" }), pending({ chatId: "c2", runId: "r2", prompt: "second" })]], [text("One"), text("Two")]);
    await titles.title();
    expect(client.chats.pendingTitles).toHaveBeenCalledWith({ limit: TITLE_LIMIT });
    expect(TITLE_LIMIT).toBe(10);
    expect(calls.map((c) => c.prompt.split("\n")[1])).toEqual(["first", "second"]);
    expect(client.chats.setTitle.mock.calls.map(([id, input]) => [id, input.title])).toEqual([
      ["c1", "One"],
      ["c2", "Two"],
    ]);
  });

  it("asks the title model with no tools, one turn, no settings and no secret, over the prompt and the replies", async () => {
    const { titles, calls } = titlesOf([[pending()]], [text("Sync cursor")]);
    await titles.title();
    const [{ prompt, options }] = calls as [(typeof calls)[number]];
    expect(options).toMatchObject({ model: "claude-haiku-5-5", tools: [], maxTurns: 1, settingSources: [], mcpServers: {}, strictMcpConfig: true, persistSession: false });
    expect(options.env).not.toHaveProperty("LINEAR_TOKEN");
    expect(options.env).not.toHaveProperty("WATCHTOWER_API_URL");
    expect(prompt).toContain("Why does the sync stop?");
    expect(prompt).toContain("The cursor is old.");
    expect(prompt).toContain("I reset it.");
  });

  it("posts the first line of the answer, trimmed and cut to 120 chars, with the model and requestedAt, then the usage", async () => {
    const long = "x".repeat(130);
    const requestedAt = "2026-11-15T11:00:00.000Z";
    const { titles, client } = titlesOf([[pending({ requestedAt }), pending({ chatId: "c2", runId: "r2" })]], [text(`\n  Reset the sync cursor  \nMore text`), text(long)]);
    await titles.title();
    expect(client.chats.setTitle).toHaveBeenNthCalledWith(1, "c1", { title: "Reset the sync cursor", model: TITLE_MODEL, requestedAt });
    expect(client.chats.setTitle).toHaveBeenNthCalledWith(2, "c2", { title: "x".repeat(120), model: TITLE_MODEL, requestedAt: null });
    expect(client.runs.addUsage).toHaveBeenCalledTimes(2);
    expect(client.runs.addUsage).toHaveBeenNthCalledWith(1, "r1", expect.objectContaining({ source: "title", sessionId: "sdk-1", at: at.toISOString() }));
    expect(client.runs.addUsage.mock.calls[0]![1]).toMatchObject({ models: { [TITLE_MODEL]: { inputTokens: 100, outputTokens: 20 } } });
  });

  it("drops the quotes around the title", () => {
    expect(titleOf('"Reset the sync cursor"')).toBe("Reset the sync cursor");
    expect(titleOf("  ")).toBe("");
    expect(titleOf("“Reset”")).toBe("Reset");
  });

  it("keeps quotes that are not a matched pair around the whole line", () => {
    expect(titleOf('"Foo" and "Bar"')).toBe('"Foo" and "Bar"');
    expect(titleOf("'Tis the \"season\"")).toBe("'Tis the \"season\"");
    expect(titleOf('"Reset”')).toBe('"Reset”');
  });

  it("ends the first line at a bare carriage return", () => {
    expect(titleOf("A\rB")).toBe("A");
  });

  it("logs an empty answer once, and the chat stays pending for the next round", async () => {
    const { titles, client, log } = titlesOf([[pending()], [pending()]], [text("  \n "), text("Sync cursor")]);
    await titles.title();
    expect(client.chats.setTitle).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("title c1: the answer has no text");
    await titles.title();
    expect(client.chats.setTitle).toHaveBeenCalledWith("c1", expect.objectContaining({ title: "Sync cursor" }));
  });

  it("logs a query error once and goes to the next chat", async () => {
    const { titles, client, log } = titlesOf(
      [[pending({ chatId: "c1" }), pending({ chatId: "c2" }), pending({ chatId: "c3" })]],
      [new Error("spawn claude ENOENT"), [result({ subtype: "error_max_turns", is_error: true })], text("Three")],
    );
    await titles.title();
    expect(log.mock.calls.map(([m]) => m)).toEqual(["title c1: Error: spawn claude ENOENT", "title c2: error_max_turns"]);
    expect(client.chats.setTitle.mock.calls.map(([id]) => id)).toEqual(["c3"]);
  });

  it.each([
    ["usage limit", limitHit, "usage limit"],
    ["auth error", authFailed, "refused the token"],
  ])("stops the round at a %s, with one log line until a query succeeds", async (_name, failure, logged) => {
    const chats = () => [pending({ chatId: "c1" }), pending({ chatId: "c2" })];
    const { titles, client, calls, log } = titlesOf([chats(), chats(), chats(), chats()], [failure(), failure(), text("One"), text("Two"), failure()]);
    await titles.title();
    expect(calls).toHaveLength(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain(logged);
    await titles.title();
    expect(calls).toHaveLength(2);
    expect(log).toHaveBeenCalledTimes(1);
    await titles.title();
    expect(client.chats.setTitle.mock.calls.map(([id]) => id)).toEqual(["c1", "c2"]);
    // A query succeeded: the next stop logs again.
    await titles.title();
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("stops the round at a rejected rate_limit_event", async () => {
    const event = { type: "rate_limit_event", rate_limit_info: { status: "rejected" }, session_id: "sdk-1" } as unknown as SDKMessage;
    const { titles, calls, log } = titlesOf([[pending({ chatId: "c1" }), pending({ chatId: "c2" })]], [[event, result({ subtype: "error_during_execution", is_error: true })]]);
    await titles.title();
    expect(calls).toHaveLength(1);
    expect(log.mock.calls[0]![0]).toContain("usage limit");
  });

  it("drops the chat on a 409 of the post, and the next round lists it again", async () => {
    const { titles, client, calls, log } = titlesOf([[pending({ chatId: "c1" }), pending({ chatId: "c2" })], [pending({ chatId: "c1" })]], [text("One"), text("Two"), text("One again")]);
    client.chats.setTitle.mockRejectedValueOnce(new ApiRequestError(409, { error: "conflict" }));
    await titles.title();
    expect(log).not.toHaveBeenCalled();
    expect(client.chats.setTitle.mock.calls.map(([id]) => id)).toEqual(["c1", "c2"]);
    await titles.title();
    expect(calls).toHaveLength(3);
    expect(client.chats.setTitle).toHaveBeenLastCalledWith("c1", expect.objectContaining({ title: "One again" }));
  });

  it("stops the round at once on the abort signal, and aborts the query", async () => {
    const started = deferred();
    let queryAborted = false;
    const hang = (signal: AbortSignal) =>
      (async function* (): AsyncGenerator<SDKMessage> {
        started.resolve();
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        queryAborted = true;
        // A query that does not end on its abort.
        await new Promise(() => {});
      })();
    const { titles, client, calls, log } = titlesOf([[pending({ chatId: "c1" }), pending({ chatId: "c2" })]], [hang]);
    const abort = new AbortController();
    const round = titles.title(abort.signal);
    await started.promise;
    abort.abort(new Error("stop"));
    await expect(round).rejects.toThrow("stop");
    expect(queryAborted).toBe(true);
    expect(calls).toHaveLength(1);
    expect(client.chats.setTitle).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});

describe("createSyncJob titles", () => {
  it("kicks a round of titles at most once each hintMs, and stop() aborts it", async () => {
    let aborted = false;
    const title = vi.fn((signal: AbortSignal) => new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(void (aborted = true)))));
    const job = createSyncJob({ team: "WT", client: {} as never, linear: {} as LinearPort, syncMs: 60_000, hints: undefined, hintMs: 30_000, titles: { title }, log: () => {} });
    void job.title();
    void job.title();
    expect(title).toHaveBeenCalledTimes(1);
    await job.stop();
    expect(aborted).toBe(true);
  });
});
