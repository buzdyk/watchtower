import { describe, expect, it } from "vitest";
import { setup } from "./helpers.ts";

describe("auth", () => {
  it("serves /health without a token", async () => {
    const { call } = await setup();
    expect(await call("GET", "/health", undefined, null)).toEqual({ status: 200, body: { ok: true } });
  });

  it("rejects a missing or wrong token", async () => {
    const { call } = await setup();
    expect((await call("GET", "/runs", undefined, null)).status).toBe(401);
    const wrong = await call("GET", "/runs", undefined, "nope");
    expect(wrong).toEqual({ status: 401, body: { error: "unauthorized" } });
  });

  it("accepts every request when no token is set", async () => {
    const { call } = await setup({ token: "" });
    expect((await call("GET", "/runs", undefined, null)).status).toBe(200);
    expect((await call("GET", "/runs", undefined, "anything")).status).toBe(200);
  });

  it("answers unknown routes with 404 for an authed caller", async () => {
    const { call } = await setup();
    expect(await call("GET", "/nothing")).toEqual({ status: 404, body: { error: "not found" } });
  });
});
