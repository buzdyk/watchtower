// The dev script sets WATCHTOWER_API_WATCH=1: the parent of the api is then `tsx watch`. After an exit of
// the api, `tsx watch` waits for a change to a file, so the container of compose stays up and unhealthy, and
// its restart policy does not apply. A fatal start error therefore also stops `tsx watch`: on a SIGTERM
// it exits non-zero (with the exit code of the api, or 143 when the api exited first).
export type FatalDeps = {
  env: NodeJS.ProcessEnv;
  ppid: number;
  error: (message: string) => void;
  on: (signal: "SIGTERM", listener: () => void) => void;
  kill: (pid: number, signal: "SIGTERM") => void;
  exit: (code: number) => never;
};

const processDeps = (): FatalDeps => ({
  env: process.env,
  ppid: process.ppid,
  error: (message) => console.error(message),
  on: (signal, listener) => process.on(signal, listener),
  kill: (pid, signal) => process.kill(pid, signal),
  exit: (code) => process.exit(code),
});

export function exitAtStart(message: string, deps: FatalDeps = processDeps()): never {
  deps.error(message);
  if (deps.env.WATCHTOWER_API_WATCH === "1") {
    // `tsx watch` sends the SIGTERM back to the api. With a listener, the signal does not kill the api
    // before the exit below, so the api exits 1, not by the signal.
    deps.on("SIGTERM", () => {});
    try {
      deps.kill(deps.ppid, "SIGTERM");
    } catch (err) {
      deps.error(`The api cannot stop its tsx watch (pid ${deps.ppid}): ${(err as Error).message}`);
    }
  }
  return deps.exit(1);
}
