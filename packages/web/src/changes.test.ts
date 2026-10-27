import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ChangeSignal, eventSourceChanges } from "./changes.tsx";

// An EventSource that the test drives.
class FakeEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static all: FakeEventSource[] = [];
  readyState = FakeEventSource.CONNECTING;
  constructor(readonly url: string) {
    super();
    FakeEventSource.all.push(this);
  }
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
  send(type: string, data = "{}") {
    this.readyState = FakeEventSource.OPEN;
    this.dispatchEvent(new MessageEvent(type, { data }));
  }
  // closed: the browser does not connect again, for example after a 502.
  fail(closed = false) {
    this.readyState = closed ? FakeEventSource.CLOSED : FakeEventSource.CONNECTING;
    this.dispatchEvent(new Event("error"));
  }
}

const change = (topic: string) => JSON.stringify({ topic });
const topicsOf = (signal: ChangeSignal) => (signal.kind === "change" ? [...signal.topics].sort() : signal.kind);

describe("eventSourceChanges", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.all = [];
    vi.stubGlobal("EventSource", FakeEventSource);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function listen(source = eventSourceChanges("/api/events")) {
    const signals: ChangeSignal[] = [];
    const unsubscribe = source.subscribe((signal) => signals.push(signal));
    return { source, signals, unsubscribe, topics: () => signals.map(topicsOf) };
  }

  it("opens one stream for all its listeners, and closes it after the last one goes", () => {
    const one = listen();
    const two = listen(one.source);
    expect(FakeEventSource.all.map((s) => s.url)).toEqual(["/api/events"]);
    one.unsubscribe();
    expect(FakeEventSource.all[0]!.readyState).not.toBe(FakeEventSource.CLOSED);
    two.unsubscribe();
    expect(FakeEventSource.all[0]!.readyState).toBe(FakeEventSource.CLOSED);
    listen(one.source);
    expect(FakeEventSource.all).toHaveLength(2);
  });

  it("sends ready, and the changes of a transaction as one signal", () => {
    const { topics } = listen();
    const stream = FakeEventSource.all[0]!;
    stream.send("ready");
    stream.send("change", change("watches"));
    stream.send("change", change("runs"));
    stream.send("change", change("watches"));
    expect(topics()).toEqual(["ready"]);
    vi.advanceTimersByTime(50);
    expect(topics()).toEqual(["ready", ["runs", "watches"]]);
    stream.send("change", change("questions"));
    vi.advanceTimersByTime(50);
    expect(topics()).toEqual(["ready", ["runs", "watches"], ["questions"]]);
  });

  it("drops the pending changes on ready: the views load all their data", () => {
    const { topics } = listen();
    const stream = FakeEventSource.all[0]!;
    stream.send("change", change("watches"));
    stream.send("ready");
    vi.advanceTimersByTime(50);
    expect(topics()).toEqual(["ready"]);
  });

  it("ignores a change that is not JSON", () => {
    const { topics } = listen();
    FakeEventSource.all[0]!.send("change", "not json");
    vi.advanceTimersByTime(50);
    expect(topics()).toEqual([]);
  });

  it("sends lost on an error, and leaves a stream that the browser opens again", () => {
    const { topics } = listen();
    FakeEventSource.all[0]!.fail();
    expect(topics()).toEqual(["lost"]);
    vi.advanceTimersByTime(60_000);
    expect(FakeEventSource.all).toHaveLength(1);
  });

  it("opens a new stream after a wait when the browser closed the last one", () => {
    const { topics, unsubscribe } = listen();
    FakeEventSource.all[0]!.fail(true);
    expect(topics()).toEqual(["lost"]);
    vi.advanceTimersByTime(4999);
    expect(FakeEventSource.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.all).toHaveLength(2);
    FakeEventSource.all[1]!.send("ready");
    expect(topics()).toEqual(["lost", "ready"]);

    // No new stream after the last listener goes.
    FakeEventSource.all[1]!.fail(true);
    unsubscribe();
    vi.advanceTimersByTime(60_000);
    expect(FakeEventSource.all).toHaveLength(2);
  });
});
