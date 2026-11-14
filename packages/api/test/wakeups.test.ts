import { describe, expect, it } from "vitest";
import { agentRun, questionInput, setup } from "./helpers.ts";

describe("wakeups", () => {
  it("lists pending wakeups oldest first and drops acked ones", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client);
    const q1 = (await call("POST", "/questions", questionInput(run.id))).body;
    const q2 = (await call("POST", "/questions", questionInput(run.id))).body;
    await call("POST", `/questions/${q1.id}/answer`, { optionKey: "a" });
    await call("POST", `/questions/${q2.id}/answer`, { optionKey: "b" });

    const pending = (await call("GET", "/wakeups?team=WT")).body;
    expect(pending.map((w: { refId: string }) => w.refId)).toEqual([q1.id, q2.id]);

    const acked = await call("POST", `/wakeups/${pending[0].id}/ack`);
    expect(acked).toEqual({ status: 200, body: pending[0] });
    expect(await call("POST", `/wakeups/${pending[0].id}/ack`)).toEqual(acked);
    expect((await call("GET", "/wakeups?team=WT")).body).toEqual([pending[1]]);
  });

  it("returns 404 when acking an unknown wakeup", async () => {
    const { call } = await setup();
    expect(await call("POST", "/wakeups/missing/ack")).toEqual({
      status: 404,
      body: { error: "wakeup not found" },
    });
  });
});
