import { describe, expect, it } from "vitest";
import { type FatalDeps, exitAtStart } from "../src/fatal.ts";

class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

function deps(env: NodeJS.ProcessEnv, kill: FatalDeps["kill"] = () => {}, ppid = 4242) {
  const calls: string[] = [];
  const d: FatalDeps = {
    env,
    startPpid: 4242,
    ppid,
    error: (message) => calls.push(`error ${message}`),
    on: (signal) => calls.push(`on ${signal}`),
    kill: (pid, signal) => {
      calls.push(`kill ${pid} ${signal}`);
      kill(pid, signal);
    },
    exit: (code) => {
      throw new Exit(code);
    },
  };
  return { d, calls };
}

describe("exitAtStart", () => {
  it("under tsx watch, writes the error, stops the parent and exits 1", () => {
    const { d, calls } = deps({ WATCHTOWER_API_WATCH: "1" });
    expect(() => exitAtStart("the store is down", d)).toThrow(new Exit(1));
    expect(calls).toEqual(["error the store is down", "on SIGTERM", "kill 4242 SIGTERM"]);
  });

  // `pnpm start`, the tests: the parent is not `tsx watch`, so the api does not signal it.
  it("without WATCHTOWER_API_WATCH, writes the error and exits 1, with no signal", () => {
    const { d, calls } = deps({});
    expect(() => exitAtStart("the store is down", d)).toThrow(new Exit(1));
    expect(calls).toEqual(["error the store is down"]);
  });

  it("still exits 1 when the signal to the parent fails", () => {
    const { d, calls } = deps({ WATCHTOWER_API_WATCH: "1" }, () => {
      throw new Error("kill ESRCH");
    });
    expect(() => exitAtStart("the store is down", d)).toThrow(new Exit(1));
    expect(calls).toContain("error The api cannot stop its tsx watch (pid 4242): kill ESRCH");
  });

  // `tsx watch` died before the fatal error (SIGKILL, OOM): the new parent is PID 1 or a subreaper.
  it("does not signal a new parent, and still exits 1", () => {
    const { d, calls } = deps({ WATCHTOWER_API_WATCH: "1" }, () => {}, 1);
    expect(() => exitAtStart("the store is down", d)).toThrow(new Exit(1));
    expect(calls).toEqual([
      "error the store is down",
      "error The parent of the api changed from pid 4242 to pid 1, so the api does not signal it.",
    ]);
  });

  // A subreaper is the new parent: its pid is not 1, but it is not `tsx watch`.
  it("does not signal a new parent that is not PID 1, and still exits 1", () => {
    const { d, calls } = deps({ WATCHTOWER_API_WATCH: "1" }, () => {}, 777);
    expect(() => exitAtStart("the store is down", d)).toThrow(new Exit(1));
    expect(calls).toEqual([
      "error the store is down",
      "error The parent of the api changed from pid 4242 to pid 777, so the api does not signal it.",
    ]);
  });

  it("does not signal PID 1, also when it was the parent at the start", () => {
    const { d, calls } = deps({ WATCHTOWER_API_WATCH: "1" }, () => {}, 1);
    d.startPpid = 1;
    expect(() => exitAtStart("the store is down", d)).toThrow(new Exit(1));
    expect(calls).toEqual([
      "error the store is down",
      "error The parent of the api is pid 1, so the api does not signal it.",
    ]);
  });
});
