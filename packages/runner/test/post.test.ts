import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ApiRequestError, ApiTimeoutError, UnreadableBodyError } from "@watchtower/contract";
import { POST_TIMEOUT_MS, POST_WAITS_MS, postWaits, retryPost } from "../src/post.ts";

describe("retryPost", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // The state of a post after a time: its result, its error, or neither while it goes on.
  function start(post: () => Promise<string>) {
    const fn = vi.fn(post);
    const state: { result?: string; error?: unknown } = {};
    const done = retryPost(fn).then(
      (r) => (state.result = r),
      (e: unknown) => (state.error = e),
    );
    return { fn, state, done };
  }

  it("ends at the first 2xx, with a timeout on the try", async () => {
    const { fn, state, done } = start(async () => "ok");
    await done;
    expect(state).toEqual({ result: "ok" });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith({ timeoutMs: POST_TIMEOUT_MS });
  });

  it("tries again after 1 s and then after 2 s when the api does not answer", async () => {
    const answers = [new TypeError("fetch failed"), new ApiTimeoutError(POST_TIMEOUT_MS)];
    const { fn, state } = start(async () => {
      const err = answers.shift();
      if (err) throw err;
      return "ok";
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(3);
    expect(state).toEqual({ result: "ok" });
  });

  it("rejects with the error of the 3rd try when the api does not answer it", async () => {
    const last = new ApiRequestError(503, null);
    const errors = [new TypeError("fetch failed"), new ApiRequestError(502, null), last];
    const { fn, state } = start(async () => {
      throw errors.shift();
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fn).toHaveBeenCalledTimes(3);
    expect(state).toEqual({ error: last });
    // No 4th try.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("rejects at once, with no retry, on an answer with an error", async () => {
    const unparsed = z.object({ id: z.string() }).safeParse({}).error;
    for (const err of [new ApiRequestError(400, null), new ApiRequestError(500, null), new UnreadableBodyError(201, new SyntaxError("x")), unparsed]) {
      const { fn, state, done } = start(async () => {
        throw err;
      });
      await done;
      expect(state).toEqual({ error: err });
      expect(fn).toHaveBeenCalledTimes(1);
    }
  });

  it("waits the waits of the call, one try more than its waits", async () => {
    const fn = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const done = retryPost(fn, [5, 10, 20]).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(34);
    expect(fn).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(4);
    expect(await done).toBeInstanceOf(TypeError);
  });

  it("waits the waits of postWaits when the call gives none", async () => {
    postWaits.ms = [5];
    try {
      const { fn, state } = start(async () => {
        throw new TypeError("fetch failed");
      });
      await vi.advanceTimersByTimeAsync(5);
      expect(fn).toHaveBeenCalledTimes(2);
      expect(state.error).toBeInstanceOf(TypeError);
    } finally {
      postWaits.ms = POST_WAITS_MS;
    }
  });
});
