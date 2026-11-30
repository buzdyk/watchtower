import { describe, expect, it } from "vitest";
import { RecordAsk, RecordCheckResult } from "./asks.ts";

describe("record ask", () => {
  const ask = { runId: "r1", title: "Merge PR #12", body: "The checks pass." };

  it("takes an http or https url, trimmed, with an optional label of 1 to 40 characters", () => {
    expect(RecordAsk.parse({ ...ask, url: " https://github.com/buzdyk/watchtower/pull/12 ", urlLabel: " PR #12 " })).toMatchObject({
      url: "https://github.com/buzdyk/watchtower/pull/12",
      urlLabel: "PR #12",
    });
    expect(RecordAsk.parse({ ...ask, url: "http://localhost:5173/inbox/asks" })).not.toHaveProperty("urlLabel");
    expect(RecordAsk.parse({ ...ask, url: "https://a.io", urlLabel: "a".repeat(40) }).urlLabel).toHaveLength(40);
    expect(RecordAsk.parse(ask)).not.toHaveProperty("url");
  });

  it("normalizes the url, so a url with no slashes after the scheme is not a relative link", () => {
    expect(RecordAsk.parse({ ...ask, url: "http:github.com/x" }).url).toBe("http://github.com/x");
    expect(RecordAsk.parse({ ...ask, url: "HTTPS://GitHub.com/a b" }).url).toBe("https://github.com/a%20b");
  });

  it("takes a url of 2000 characters and refuses a url of 2001 characters, after the normalization", () => {
    const of = (length: number) => `https://a.io/${"a".repeat(length - "https://a.io/".length)}`;
    expect(RecordAsk.parse({ ...ask, url: of(2000) }).url).toHaveLength(2000);
    expect(RecordAsk.safeParse({ ...ask, url: of(2001) }).success).toBe(false);
    // "https://a.io" becomes "https://a.io/": the slash makes it 2001 characters.
    expect(RecordAsk.safeParse({ ...ask, url: `https://a.io${"?".padEnd(1988, "a")}` }).success).toBe(false);
  });

  it("refuses a url with another scheme or no scheme, with a user name or password, over 2000 characters, and a label without a url or a blank or long label", () => {
    for (const url of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "github.com/buzdyk/watchtower",
      "",
      `https://a.io/${"a".repeat(1990)}`,
      "https://admin:s3cret@github.com/",
      "https://admin@github.com/",
      "https://:s3cret@github.com/",
    ]) {
      expect(RecordAsk.safeParse({ ...ask, url }).success).toBe(false);
    }
    expect(RecordAsk.safeParse({ ...ask, url: "https://admin@github.com/" }).error?.issues[0]?.message).toContain("no user name or password");
    expect(RecordAsk.safeParse({ ...ask, urlLabel: "PR #12" }).success).toBe(false);
    for (const urlLabel of [" ", "a".repeat(41)]) expect(RecordAsk.safeParse({ ...ask, url: "https://a.io", urlLabel }).success).toBe(false);
  });
});

describe("record check result", () => {
  const result = { runId: "r1", result: "needs-user", body: "Open the release." } as const;

  it("takes the url and the label of the page of the action as record ask does", () => {
    expect(RecordCheckResult.parse({ ...result, url: " http:github.com/x ", urlLabel: " Release " })).toMatchObject({
      url: "http://github.com/x",
      urlLabel: "Release",
    });
    expect(RecordCheckResult.parse(result)).not.toHaveProperty("url");
  });

  it("refuses a url that record ask refuses, and a label without a url", () => {
    for (const url of ["javascript:alert(1)", "https://admin:s3cret@github.com/"]) {
      expect(RecordCheckResult.safeParse({ ...result, url }).success).toBe(false);
    }
    expect(RecordCheckResult.safeParse({ ...result, urlLabel: "Release" }).success).toBe(false);
  });
});
