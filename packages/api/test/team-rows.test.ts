import { createTeamWriter, WRITER_HEADERS } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { bundles } from "../src/db/schema.ts";
import { setup, TOKEN } from "./helpers.ts";

const noTeam = (team: string) => ({ status: 400, body: { error: `no team ${team}`, issues: [{ path: "team", message: `no team ${team}` }] } });

// The rows of the teams table (WT-1150, ADR 0033): GET /teams and POST /teams, and the 400 of the writes of a team with
// no row.
describe("the teams table", () => {
  it("POST /teams makes the row of a new key, and GET /teams lists the rows in the order of team", async () => {
    const { call, client } = await setup();
    const made = await call("POST", "/teams", { team: "AB" });
    expect(made).toEqual({ status: 201, body: { team: "AB", createdAt: expect.any(String) } });
    const list = await client.teams.list();
    expect(list.map((t) => t.team)).toEqual(["AB", "NS", "WT"]);
    expect(list[0]).toEqual(made.body);
  });

  it("POST /teams gives 409 for a key with a row, 400 for a key that is not a team key or another field", async () => {
    const { call } = await setup();
    expect(await call("POST", "/teams", { team: "NS" })).toEqual({ status: 409, body: { error: "team NS exists" } });
    expect(await call("POST", "/teams", { team: "WT" })).toEqual({ status: 409, body: { error: "team WT exists" } });
    for (const body of [{ team: "ab" }, { team: "1A" }, {}, { team: "AB", name: "x" }]) expect((await call("POST", "/teams", body)).status).toBe(400);
    expect((await call("GET", "/teams")).body.map((t: { team: string }) => t.team)).toEqual(["NS", "WT"]);
  });

  it("POST /teams gives 403 to a team token and to the headers of the overseer, and makes no row", async () => {
    const { app, call } = await setup();
    const token = (await call("POST", "/team-tokens", { team: "NS" })).body.token as string;
    expect(await call("POST", "/teams", { team: "AB" }, token)).toEqual({ status: 403, body: { error: "only the global token makes a team" } });
    const marks: Record<string, string>[] = [{ [WRITER_HEADERS.actor]: "overseer" }, { [WRITER_HEADERS.actor]: "overseer", [WRITER_HEADERS.onBehalf]: "user" }];
    for (const headers of marks) {
      const res = await app.request("/teams", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
        body: JSON.stringify({ team: "AB" }),
      });
      expect([res.status, await res.json()]).toEqual([403, { error: "only a person makes a team" }]);
    }
    expect((await call("GET", "/teams")).body.map((t: { team: string }) => t.team)).toEqual(["NS", "WT"]);
  });

  it("GET /teams gives a team token only the row of its team", async () => {
    const { call } = await setup({ teams: ["NS", "AB"] });
    const token = (await call("POST", "/team-tokens", { team: "NS" })).body.token as string;
    expect(await call("GET", "/teams", undefined, token)).toEqual({ status: 200, body: [{ team: "NS", createdAt: expect.any(String) }] });
  });

  it("gives 400 no team to the make of a token and the set of a bundle of a team with no row, and writes nothing", async () => {
    const { call, db } = await setup();
    await db.insert(bundles).values({ name: "light", createdAt: new Date().toISOString() });
    expect(await call("POST", "/team-tokens", { team: "ZZ" })).toEqual(noTeam("ZZ"));
    expect(await call("PUT", "/teams/ZZ/bundle", { bundle: "light" })).toEqual(noTeam("ZZ"));
    expect((await call("GET", "/team-tokens")).body).toEqual([]);
    expect((await call("GET", "/teams/ZZ/bundle")).status).toBe(404);
    // After the make of the row, both pass.
    expect((await call("POST", "/teams", { team: "ZZ" })).status).toBe(201);
    expect((await call("POST", "/team-tokens", { team: "ZZ" })).status).toBe(201);
    expect((await call("PUT", "/teams/ZZ/bundle", { bundle: "light" })).status).toBe(200);
  });

  it("has the client calls: the list in createClient, the make in createTeamWriter", async () => {
    const { app, client } = await setup({ teams: [] });
    const writer = createTeamWriter({
      baseUrl: "http://watchtower.test",
      token: TOKEN,
      fetch: (input, init) => Promise.resolve(app.request(input instanceof Request ? input : String(input), init)),
    });
    const made = await writer.create({ team: "AB" });
    expect(await client.teams.list()).toEqual([made, { team: "WT", createdAt: expect.any(String) }]);
  });
});
