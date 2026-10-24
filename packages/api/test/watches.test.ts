import { describe, expect, it } from "vitest";
import { setup } from "./helpers.ts";

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

describe("watches", () => {
  it("starts a watch without an issue from a prompt, with a scoping run", async () => {
    const { call } = setup();
    const { status, body } = await call("POST", "/watches", { prompt: "Look into the runner logs", issue: null });
    expect(status).toBe(201);
    expect(body.watch).toMatchObject({ issue: null });
    expect(body.watch.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.run).toMatchObject({
      watchId: body.watch.id,
      issue: null,
      kind: "scoping",
      prompt: "Look into the runner logs",
      status: "queued",
    });
  });

  it("starts a watch on an issue without a prompt, with a scoping run", async () => {
    const { client } = setup();
    const { watch, run } = await client.watches.create({ prompt: "", issue: "WT-1" });
    expect(watch.issue).toBe("WT-1");
    expect(run).toMatchObject({ watchId: watch.id, issue: "WT-1", kind: "scoping", prompt: "" });
  });

  it("starts a watch on an issue with a prompt, with a scoping run", async () => {
    const { client } = setup();
    const { watch, run } = await client.watches.create({ prompt: "Keep it small", issue: "WT-1" });
    expect(watch.issue).toBe("WT-1");
    expect(run).toMatchObject({ issue: "WT-1", kind: "scoping", prompt: "Keep it small" });
  });

  it("returns 400 on the prompt without an issue key and a prompt", async () => {
    const { call, client } = setup();
    const { status, body } = await call("POST", "/watches", { prompt: "  ", issue: null });
    expect(status).toBe(400);
    expect(body.issues).toEqual([{ path: "prompt", message: "write a prompt, or give an issue key" }]);
    expect(await client.watches.list()).toEqual([]);
  });

  it("starts a watch on an issue with an implementation run, and not without an issue", async () => {
    const { call, client } = setup();
    const { run } = await client.watches.create({ issue: "WT-1", kind: "implementation" });
    expect(run).toMatchObject({ issue: "WT-1", kind: "implementation" });

    const { status, body } = await call("POST", "/watches", { prompt: "Build it", kind: "implementation" });
    expect(status).toBe(400);
    expect(body.error).toBe("an implementation run needs a watch with an issue");
    // The transaction leaves no watch without its run.
    expect(await client.watches.list()).toHaveLength(1);
  });

  it("gets a watch with its runs, oldest first, and lists watches by issue, newest first", async () => {
    const { client } = setup();
    const first = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(first.run.id, { status: "done" });
    const dev = await client.runs.create({ watchId: first.watch.id, kind: "implementation" });
    const other = await client.watches.create({ prompt: "Explore" });
    await client.runs.update(dev.id, { status: "done" });
    const second = await client.watches.create({ issue: "WT-1" });

    const got = await client.watches.get(first.watch.id);
    expect(got).toMatchObject({ id: first.watch.id, issue: "WT-1", createdAt: first.watch.createdAt });
    expect(got.runs.map((r) => r.id)).toEqual([first.run.id, dev.id]);

    expect((await client.watches.list({ issue: "WT-1" })).map((w) => w.id)).toEqual([
      second.watch.id,
      first.watch.id,
    ]);
    expect((await client.watches.list()).map((w) => w.id)).toEqual([
      second.watch.id,
      other.watch.id,
      first.watch.id,
    ]);
  });

  it("returns 404 for an unknown watch", async () => {
    const { client } = setup();
    expect(await errorOf(client.watches.get("missing"))).toMatchObject({
      status: 404,
      body: { error: "watch not found" },
    });
  });

  it("allows one queued or running run per watch, with or without an issue", async () => {
    const { client } = setup();
    const { watch, run } = await client.watches.create({ prompt: "Explore" });
    expect(await errorOf(client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Go on" }))).toMatchObject({
      status: 409,
      body: { error: "the watch already has a queued or running run" },
    });
    await client.runs.update(run.id, { status: "done" });
    expect((await client.runs.create({ watchId: watch.id, kind: "scoping", prompt: "Go on" })).status).toBe("queued");
    // A second watch on the same issue does not start a second active run for the issue.
    await client.watches.create({ issue: "WT-1" });
    expect(await errorOf(client.watches.create({ issue: "WT-1" }))).toMatchObject({ status: 409 });
    expect(await client.watches.list({ issue: "WT-1" })).toHaveLength(1);
  });
});
