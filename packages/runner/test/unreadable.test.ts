import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ApiRequestError, type Client, UnreadableRunError } from "@watchtower/contract";
import { failUnfailed, logOnce, unreadableSkipper } from "../src/unreadable.ts";
import { deferred } from "./fakes.ts";

function unreadableRun(runId: string | null): UnreadableRunError {
  const parsed = z.object({ id: z.string() }).safeParse({ id: 1 });
  return new UnreadableRunError(runId, { id: runId, kind: "scoping" }, parsed.error!);
}

describe("logOnce", () => {
  it("logs one line for each run ID, a null ID included", () => {
    const logs: string[] = [];
    const once = logOnce((l) => logs.push(l));
    once("r1", "a");
    once("r1", "b");
    once(null, "c");
    once(null, "d");
    once("r2", "e");
    expect(logs).toEqual(["a", "c", "e"]);
  });

  it("keeps a set for each logger", () => {
    const logs: string[] = [];
    const first = logOnce((l) => logs.push(l));
    const second = logOnce((l) => logs.push(l));
    first("r1", "a");
    second("r1", "b");
    expect(logs).toEqual(["a", "b"]);
  });
});

describe("unreadableSkipper", () => {
  it("names the process and logs each run once", () => {
    const logs: string[] = [];
    const skip = unreadableSkipper((l) => logs.push(l), "supervisor");
    skip("resume", unreadableRun(null), "r1");
    skip("interrupt stale", unreadableRun("r1"));
    expect(logs).toEqual([
      "resume: The run r1 does not parse: id: Invalid input: expected string, received number. The supervisor skips the run: a newer supervisor can read it.",
    ]);
  });
});

describe("failUnfailed", () => {
  const clientOf = (failUnreadable: (runId: string, error: string) => Promise<void>) =>
    ({ runs: { failUnreadable: vi.fn(failUnreadable) } }) as unknown as Client & {
      runs: { failUnreadable: ReturnType<typeof vi.fn> };
    };

  it("drops a run whose fail succeeds or answers 404, and keeps one whose fail fails", async () => {
    const logs: string[] = [];
    const client = clientOf(async (runId) => {
      if (runId === "gone") throw new ApiRequestError(404, null);
      if (runId === "down") throw new Error("503");
    });
    const unfailed = new Map([
      ["down", "e1"],
      ["gone", "e2"],
      ["ok", "e3"],
    ]);
    await failUnfailed(client, unfailed, (l) => logs.push(l), "runner", "claim");
    expect(client.runs.failUnreadable.mock.calls).toEqual([
      ["down", "e1"],
      ["gone", "e2"],
      ["ok", "e3"],
    ]);
    expect([...unfailed.keys()]).toEqual(["down"]);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toBe("run down: the runner cannot fail the unreadable run. The next claim tries again: Error: 503");
    expect(logs[1]).toMatch(/^run gone: the unreadable run is gone: /);
  });

  it("starts no PATCH after stopped gives true", async () => {
    const gate = deferred();
    let stopped = false;
    const client = clientOf(() => gate.promise);
    const unfailed = new Map([
      ["r1", "e1"],
      ["r2", "e2"],
    ]);
    const failing = failUnfailed(client, unfailed, () => {}, "runner", "claim", () => stopped);
    await vi.waitFor(() => expect(client.runs.failUnreadable).toHaveBeenCalledTimes(1));
    stopped = true;
    gate.resolve();
    await failing;
    expect(client.runs.failUnreadable.mock.calls).toEqual([["r1", "e1"]]);
    expect([...unfailed.keys()]).toEqual(["r2"]);
  });
});
