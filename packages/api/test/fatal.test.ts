import { describe, expect, it } from "vitest";
import { type FatalDeps, exitAtStart } from "../src/fatal.ts";

class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

function deps(env: NodeJS.ProcessEnv, kill: FatalDeps["kill"] = () => {}) {
  const calls: string[] = [];
  const d: FatalDeps = {
    env,
    ppid: 4242,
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
});
