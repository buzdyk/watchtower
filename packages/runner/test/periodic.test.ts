import { describe, expect, it, vi } from "vitest";
import { periodic } from "../src/periodic.ts";

// A run that ends when the test settles it, and the signal that it got.
function runs() {
  const signals: AbortSignal[] = [];
  const settles: ((err?: Error) => void)[] = [];
  const run = vi.fn(
    (signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        signals.push(signal);
        settles.push((err) => (err ? reject(err) : resolve()));
      }),
  );
  const settle = (err?: Error) => settles.at(-1)!(err);
  return { run, signals, settle };
}

function setup(every = 1000) {
  const r = runs();
  const clock = { now: 0 };
  const logs: string[] = [];
  const job = periodic({ name: "job", every, run: r.run, now: () => clock.now, log: (m) => logs.push(m) });
  return { ...r, clock, logs, job };
}

describe("periodic", () => {
  it("returns the active run on a kick while a run is active, and starts no second run", async () => {
    const { job, run, settle } = setup();
    const first = job.kick();
    expect(job.active).toBe(true);
    expect(job.kick()).toBe(first);
    expect(job.kick({ force: true })).toBe(first);
    expect(run).toHaveBeenCalledTimes(1);
    settle();
    await first;
    expect(job.active).toBe(false);
  });

  it("starts nothing on a kick before every has passed, and a run after it", async () => {
    const { job, run, settle, clock } = setup();
    const first = job.kick();
    settle();
    await first;
    clock.now = 999;
    await job.kick();
    expect(run).toHaveBeenCalledTimes(1);
    clock.now = 1000;
    void job.kick();
    expect(run).toHaveBeenCalledTimes(2);
    settle();
  });

  it("starts a run on a kick with force before every has passed", async () => {
    const { job, run, settle } = setup();
    const first = job.kick();
    settle();
    await first;
    const second = job.kick({ force: true });
    expect(run).toHaveBeenCalledTimes(2);
    settle();
    await second;
  });

  it("starts a run on each kick with every 0, also after the clock steps back", async () => {
    let n = 0;
    const run = vi.fn(async () => ++n);
    const clock = { now: 10_000 };
    const job = periodic({ name: "job", every: 0, run, now: () => clock.now, log: () => {} });
    expect(await job.kick()).toBe(1);
    clock.now = 9000;
    expect(await job.kick()).toBe(2);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("starts a run on a kick after the clock steps back past the last start", async () => {
    const { job, run, settle, clock } = setup();
    clock.now = 10_000;
    const first = job.kick();
    settle();
    await first;
    clock.now = 1000;
    void job.kick();
    expect(run).toHaveBeenCalledTimes(2);
    settle();
  });

  it("gives the result of the run", async () => {
    const job = periodic({ name: "job", every: 0, run: async () => 7, log: () => {} });
    expect(await job.kick()).toBe(7);
  });

  it("logs <name>: <err> when a run rejects, and the job stays usable", async () => {
    const { job, run, settle, logs } = setup(0);
    const first = job.kick();
    settle(new Error("boom"));
    await expect(first).resolves.toBeUndefined();
    expect(logs).toEqual(["job: Error: boom"]);
    expect(job.active).toBe(false);
    const second = job.kick();
    expect(run).toHaveBeenCalledTimes(2);
    settle();
    await second;
    expect(logs).toHaveLength(1);
  });

  it("logs a run that throws before it returns a promise", async () => {
    const logs: string[] = [];
    const job = periodic({
      name: "job",
      every: 0,
      run: () => {
        throw new Error("sync");
      },
      log: (m) => logs.push(m),
    });
    await job.kick();
    expect(logs).toEqual(["job: Error: sync"]);
    expect(job.active).toBe(false);
  });

  it("logs nothing when a run rejects after stop", async () => {
    const { job, settle, logs } = setup();
    const first = job.kick();
    const stopped = job.stop();
    settle(new Error("aborted"));
    await stopped;
    await first;
    expect(logs).toEqual([]);
  });

  it("aborts the signal on stop, waits for the active run, and later kicks start nothing", async () => {
    const { job, run, signals, settle, clock } = setup();
    void job.kick();
    let ended = false;
    const stopped = job.stop().then(() => (ended = true));
    expect(signals[0]!.aborted).toBe(true);
    await Promise.resolve();
    expect(ended).toBe(false);
    settle();
    await stopped;
    expect(job.active).toBe(false);
    clock.now = 10_000;
    await expect(job.kick({ force: true })).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("resolves stop at once with no active run", async () => {
    const { job, run } = setup();
    await job.stop();
    await job.kick();
    expect(run).not.toHaveBeenCalled();
  });
});
