import { describe, expect, it } from "vitest";
import { TeamTokenCreate, TokenSelf } from "./schemas.ts";
import { isTeamToken, makeTeamToken, readTeamToken } from "./team-token.ts";

const b64url = (text: string) => Buffer.from(text).toString("base64url");

describe("team tokens", () => {
  it("parses the payload of a made token to its team", () => {
    const token = makeTeamToken({ team: "NS" });
    expect(isTeamToken(token)).toBe(true);
    expect(readTeamToken(token)).toEqual({ team: "NS" });
  });

  it("reads the team of a token from before the team-only tokens, and ignores its repo", () => {
    expect(readTeamToken(`wtp.${b64url('{"v":1,"team":"NS","repo":"o/r"}')}.x`)).toEqual({ team: "NS" });
    expect(readTeamToken(`wtp.${b64url('{"v":1,"team":"NS","repo":"no-slash"}')}.x`)).toBeUndefined();
  });

  it("has the format wtp.<payload>.<secret>: base64url with no padding, and a secret of 32 bytes", () => {
    const token = makeTeamToken({ team: "NS" });
    const [prefix, payload, secret] = token.split(".");
    expect(prefix).toBe("wtp");
    expect(JSON.parse(Buffer.from(payload!, "base64url").toString())).toEqual({ v: 1, team: "NS" });
    expect(payload).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(secret!, "base64url")).toHaveLength(32);
    expect(makeTeamToken({ team: "NS" })).not.toBe(token);
  });

  it("reads no team from a value that is not a team token", () => {
    expect(readTeamToken("test-token")).toBeUndefined();
    expect(readTeamToken(`wtp.${b64url('{"v":1,"team":"NS","repo":"o/r"}')}`)).toBeUndefined();
    expect(readTeamToken(`wtp.${b64url('{"v":2,"team":"NS","repo":"o/r"}')}.x`)).toBeUndefined();
    expect(readTeamToken(`wtp.${b64url('{"v":1,"team":"ns","repo":"o/r"}')}.x`)).toBeUndefined();
    expect(readTeamToken("wtp.not json!.x")).toBeUndefined();
    expect(readTeamToken(`wtp.${b64url("nope")}.x`)).toBeUndefined();
    expect(isTeamToken("test-token")).toBe(false);
  });

  it("takes a team key only, and drops a repo of an older client", () => {
    expect(TeamTokenCreate.parse({ team: "NS" })).toEqual({ team: "NS" });
    expect(TeamTokenCreate.parse({ team: "NS", repo: "o/r" })).toEqual({ team: "NS" });
    expect(TeamTokenCreate.safeParse({ team: "ns" }).success).toBe(false);
    expect(TokenSelf.parse({ team: null })).toEqual({ team: null });
  });
});
