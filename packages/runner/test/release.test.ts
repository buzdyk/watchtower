import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, ApiTimeoutError, type Client, type PutRelease, type Release } from "@watchtower/contract";
import { POST_TIMEOUT_MS } from "../src/post.ts";
import { reportRelease } from "../src/release.ts";

const SHA = "a".repeat(40);
const body: PutRelease = {
  status: "done",
  sha: SHA,
  failedStep: null,
  prs: [{ number: 5, title: "WT-5: a change", url: "https://github.com/buzdyk/watchtower/pull/5" }],
};
const release: Release = {
  id: "rel-1",
  runId: "run-1",
  status: "done",
  sha: SHA,
  prevSha: null,
  failedStep: null,
  prs: [{ ...body.prs[0]!, issue: "WT-5" }],
  startedAt: "2026-11-07T10:00:00.000Z",
  finishedAt: "2026-11-07T10:01:00.000Z",
};

// A client with only releases.finish, which gives the answers in turn.
function clientWith(answers: (Release | Error)[]) {
  const finish = vi.fn(async () => {
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer!;
  });
  return { client: { releases: { finish } } as unknown as Client, finish };
}

describe("reportRelease", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("puts the release of the run with a timeout on each try", async () => {
    const { client, finish } = clientWith([release]);
    await expect(reportRelease(client, "run-1", body)).resolves.toEqual(release);
    expect(finish).toHaveBeenCalledWith("run-1", body, { timeoutMs: POST_TIMEOUT_MS });
  });

  it("tries again when the api does not answer, and takes the release of the retry", async () => {
    const { client, finish } = clientWith([new ApiTimeoutError(POST_TIMEOUT_MS), release]);
    const done = reportRelease(client, "run-1", body);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(done).resolves.toEqual(release);
    expect(finish).toHaveBeenCalledTimes(2);
  });

  it("gives null on a 409, with no other try: the release already ended", async () => {
    const { client, finish } = clientWith([new ApiRequestError(409, { error: "the run is failed" })]);
    await expect(reportRelease(client, "run-1", body)).resolves.toBeNull();
    expect(finish).toHaveBeenCalledTimes(1);
  });

  it("rejects with another error of the api", async () => {
    const err = new ApiRequestError(404, { error: "not a release ops run" });
    const { client } = clientWith([err]);
    await expect(reportRelease(client, "run-1", body)).rejects.toBe(err);
  });
});
