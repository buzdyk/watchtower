import { describe, expect, it } from "vitest";
import { TeamTokenCreate, TokenSelf } from "./schemas.ts";
import { isTeamToken, makeTeamToken, readTeamToken } from "./team-token.ts";

const b64url = (text: string) => Buffer.from(text).toString("base64url");

describe("team tokens", () => {
  it("parses the payload of a made token to its team and its repo", () => {
    const token = makeTeamToken({ team: "NS", repo: "buzdyk/nest-scout" });
    expect(isTeamToken(token)).toBe(true);
    expect(readTeamToken(token)).toEqual({ team: "NS", repo: "buzdyk/nest-scout" });
  });

  it("has the format wtp.<payload>.<secret>: base64url with no padding, and a secret of 32 bytes", () => {
    const token = makeTeamToken({ team: "NS", repo: "o/r" });
    const [prefix, payload, secret] = token.split(".");
    expect(prefix).toBe("wtp");
    expect(JSON.parse(Buffer.from(payload!, "base64url").toString())).toEqual({ v: 1, team: "NS", repo: "o/r" });
    expect(payload).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(secret!, "base64url")).toHaveLength(32);
    expect(makeTeamToken({ team: "NS", repo: "o/r" })).not.toBe(token);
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

  it("takes a repo owner/name only", () => {
    expect(TeamTokenCreate.safeParse({ team: "NS", repo: "buzdyk/nest-scout" }).success).toBe(true);
    expect(TeamTokenCreate.safeParse({ team: "NS", repo: "nest-scout" }).success).toBe(false);
    expect(TeamTokenCreate.safeParse({ team: "NS", repo: "a/b/c" }).success).toBe(false);
    expect(TeamTokenCreate.safeParse({ team: "ns", repo: "a/b" }).success).toBe(false);
    expect(TokenSelf.parse({ team: null, repo: null })).toEqual({ team: null, repo: null });
  });
});
