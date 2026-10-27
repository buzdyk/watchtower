import { describe, expect, it } from "vitest";
import { suggestions } from "../src/db/schema.ts";
import { agentRun, issueInput, setup } from "./helpers.ts";

const items = [
  { issue: "WT-20", summary: "It unblocks the proofs in runs." },
  { issue: "WT-7", summary: "It is the next step of the epic." },
];

// A watch without an issue with a running run.
async function running() {
  const t = await setup();
  const run = await agentRun(t.client, null);
  return { ...t, run };
}

describe("suggestions", () => {
  it("stores the list of the run, and the watch gives its lists oldest first, items in the order of the agent", async () => {
    const { client, call, run } = await running();
    expect((await client.watches.get(run.watchId)).suggestions).toEqual([]);
    const { status, body } = await call("POST", `/watches/${run.watchId}/suggestions`, { runId: run.id, items });
    expect(status).toBe(201);
    expect(body).toMatchObject({ watchId: run.watchId, runId: run.id, items });
    const second = await client.watches.suggest(run.watchId, { runId: run.id, items: [items[1]!] });
    const watch = await client.watches.get(run.watchId);
    expect(watch.suggestions.map((s) => s.id)).toEqual([body.id, second.id]);
    expect(watch.suggestions[0]!.items.map((i) => i.issue)).toEqual(["WT-20", "WT-7"]);
  });

  it("returns the stored list for a tool call ID it has, and makes no second row", async () => {
    const { client, call, run } = await running();
    const input = { runId: run.id, items, toolCallId: "toolu_1" };
    const first = await call("POST", `/watches/${run.watchId}/suggestions`, input);
    expect(first.status).toBe(201);
    expect(first.body).not.toHaveProperty("toolCallId");
    const again = await call("POST", `/watches/${run.watchId}/suggestions`, input);
    expect(again).toEqual({ status: 200, body: first.body });
    expect((await client.watches.get(run.watchId)).suggestions).toHaveLength(1);
  });

  it("rejects no item, more than 50 items and a key that is not valid, and stores nothing", async () => {
    const { client, call, run } = await running();
    const post = (list: unknown) => call("POST", `/watches/${run.watchId}/suggestions`, { runId: run.id, items: list });
    const many = Array.from({ length: 51 }, (_, i) => ({ issue: `WT-${i + 1}`, summary: "Fits." }));
    for (const list of [[], many, [{ issue: "wt-1", summary: "Fits." }]]) {
      expect((await post(list)).status).toBe(400);
    }
    expect((await client.watches.get(run.watchId)).suggestions).toEqual([]);
  });

  it("returns 404 for an unknown watch or run, and 400 for a run of another watch", async () => {
    const { client, call, run } = await running();
    const other = await agentRun(client, "WT-1");
    expect((await call("POST", "/watches/missing/suggestions", { runId: run.id, items })).status).toBe(404);
    expect(await call("POST", `/watches/${run.watchId}/suggestions`, { runId: "missing", items })).toEqual({
      status: 404,
      body: { error: "run not found" },
    });
    const wrong = await call("POST", `/watches/${run.watchId}/suggestions`, { runId: other.id, items });
    expect(wrong.status).toBe(400);
    expect((await client.watches.get(run.watchId)).suggestions).toEqual([]);
  });

  it("gives the lists in the order of their time, not in the order of the insert", async () => {
    const { client, db, run } = await running();
    const row = (id: string, createdAt: string) => ({ id, watchId: run.watchId, runId: run.id, items, createdAt });
    await db.insert(suggestions).values(row("late", "2026-10-20T10:05:00.000Z"));
    await db.insert(suggestions).values(row("early", "2026-10-20T10:01:00.000Z"));
    expect((await client.watches.get(run.watchId)).suggestions.map((s) => s.id)).toEqual(["early", "late"]);
  });

  it("gives the new key to the items of a moved issue", async () => {
    const { client, call, run } = await running();
    await client.watches.suggest(run.watchId, { runId: run.id, items });
    const moved = await call("PUT", "/issues", [issueInput({ key: "NS-4", team: "NS", previousKeys: ["WT-20"] })]);
    expect(moved.status).toBe(200);
    const watch = await client.watches.get(run.watchId);
    expect(watch.suggestions[0]!.items.map((i) => i.issue)).toEqual(["NS-4", "WT-7"]);
    expect(watch.suggestions[0]!.items[0]!.summary).toBe("It unblocks the proofs in runs.");
  });
});
