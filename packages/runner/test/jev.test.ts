import { describe, expect, it, vi } from "vitest";
import { createJev, jevFromEnv, jevState } from "../src/jev.ts";
import routing from "../src/jev-routing.json" with { type: "json" };

// The test tokens are built at run time, so that no secret scanner flags this file.
const fill = (n: number) => "a1B2c3D4e5".repeat(Math.ceil(n / 10)).slice(0, n);

describe("jevState", () => {
  it("puts [redacted] in place of the value of a runner secret, as masked() does", () => {
    const env = { GH_TOKEN: "runner-gh-value", HOME: "/home/vscode" };
    expect(jevState(["the value runner-gh-value in /home/vscode"], env)).toEqual({
      state: ["the value [redacted] in /home/vscode"],
      redactions: 1,
    });
  });

  it("takes out a private key block, from its BEGIN line to its END line", () => {
    const key = `-----BEGIN OPENSSH PRIVATE KEY-----\n${fill(64)}\n${fill(40)}\n-----END OPENSSH PRIVATE KEY-----`;
    const rsa = `-----BEGIN RSA PRIVATE KEY-----\n${fill(64)}\n-----END RSA PRIVATE KEY-----`;
    expect(jevState([`before\n${key}\nafter`, rsa], {})).toEqual({ state: ["before\n[redacted]\nafter", "[redacted]"], redactions: 2 });
  });

  it("takes out a PGP key block, and a key block with no END line to the end of the part", () => {
    const pgp = `-----BEGIN PGP PRIVATE KEY BLOCK-----\n${fill(64)}\n-----END PGP PRIVATE KEY BLOCK-----`;
    const cut = `-----BEGIN RSA PRIVATE KEY-----\n${fill(64)}\n${fill(64)}`;
    expect(jevState([`a ${pgp} b`, `quoted:\n${cut}`], {})).toEqual({ state: ["a [redacted] b", "quoted:\n[redacted]"], redactions: 2 });
  });

  it.each([
    ["GitHub ghp_", "ghp_" + fill(36)],
    ["GitHub gho_", "gho_" + fill(36)],
    ["GitHub ghs_", "ghs_" + fill(36)],
    ["GitHub github_pat_", "github_pat_" + fill(22) + "_" + fill(59)],
    ["Linear", "lin_api_" + fill(40)],
    ["Anthropic", "sk-ant-api03-" + fill(80)],
    ["OpenAI", "sk-" + fill(20)],
    ["OpenAI project", "sk-proj-" + fill(48)],
    ["AWS access key", "AKIA" + "ABCDEFGH23456789"],
    ["Slack", "xoxb-" + "1234567890-" + fill(24)],
    ["JWT", "eyJ" + fill(20) + "." + "eyJ" + fill(30) + "." + fill(43)],
  ])("takes out a %s token", (_name, token) => {
    expect(jevState([`see ${token} here`], {})).toEqual({ state: ["see [redacted] here"], redactions: 1 });
  });

  it("takes out an AWS access key with an underscore after it", () => {
    expect(jevState(["AKIA" + "ABCDEFGH23456789_old"], {})).toEqual({ state: ["[redacted]_old"], redactions: 1 });
  });

  it("takes out a token after an underscore", () => {
    expect(jevState(["value_ghp_" + fill(36), "key_AKIA" + "ABCDEFGH23456789"], {})).toEqual({ state: ["value_[redacted]", "key_[redacted]"], redactions: 2 });
  });

  it("leaves text that only looks like a token prefix", () => {
    const parts = ["sk-short", "AKIA123", "the ghp_ prefix", "eyJhbGci alone"];
    expect(jevState(parts, {})).toEqual({ state: parts, redactions: 0 });
  });

  it.each([
    ["GH_TOKEN=" + fill(20), "GH_TOKEN=[redacted]"],
    ["db_password: " + fill(12), "db_password: [redacted]"],
    ['"client_secret": "' + fill(16) + '"', '"client_secret": "[redacted]"'],
    ["OPENAI_API_KEY='" + fill(10) + "'", "OPENAI_API_KEY='[redacted]'"],
    ["Password = " + fill(8), "Password = [redacted]"],
    ["https://host/?token=" + fill(24) + " end", "https://host/?token=[redacted] end"],
    ['password="' + fill(12), 'password="[redacted]'],
    ['password="p@ss\'' + fill(10) + '"', 'password="[redacted]"'],
  ])("keeps the name and takes out the value in %s", (part, filtered) => {
    expect(jevState([part], {})).toEqual({ state: [filtered], redactions: 1 });
  });

  it("leaves a secret name with a short value, or with no = or :", () => {
    const parts = ["password=short", "input_tokens: 474", "the token is in the vault", "secret = two words"];
    expect(jevState(parts, {})).toEqual({ state: parts, redactions: 0 });
  });

  it("leaves a secret name at the end of a line and the text of the next line", () => {
    const parts = ["Title: Rotate the token:\n\nDescription:\nSteps follow.", "secrets:\n  GH_TOKEN: x", "Reset the password:\nInstructions are in the wiki."];
    expect(jevState(parts, {})).toEqual({ state: parts, redactions: 0 });
  });

  it("counts a value that held an earlier [redacted]", () => {
    expect(jevState(["token=ab[redacted][redacted]", "lin_api_" + fill(40)], {})).toEqual({ state: ["token=[redacted]", "[redacted]"], redactions: 2 });
  });

  // The filter runs before the Jev timeout, so a slow filter on a long run blocks the runner.
  it.each([
    ["a run of 200k name characters", () => fill(200_000)],
    ["a long run of the word token", () => "token".repeat(4_000)],
    ["a long run of eyJ", () => "eyJ".repeat(60_000)],
  ])("filters %s in linear time", (_name, part) => {
    const text = part();
    const start = performance.now();
    expect(jevState([text], {})).toEqual({ state: [text], redactions: 0 });
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("counts a token after a secret name once", () => {
    expect(jevState(["GH_TOKEN=ghp_" + fill(36)], {})).toEqual({ state: ["GH_TOKEN=[redacted]"], redactions: 1 });
  });

  it("sends a part with no secret as is, and does not count a [redacted] that was there before", () => {
    const parts = ["Title: Show the hint\n\nDescription:\nJev reads the sighting.", "an earlier [redacted] value"];
    expect(jevState(parts, { GH_TOKEN: "runner-gh-value" })).toEqual({ state: parts, redactions: 0 });
  });

  it("counts the redactions over all parts", () => {
    expect(jevState(["lin_api_" + fill(40), "a", "AKIA" + "ABCDEFGH23456789 and runner-gh-value"], { GH_TOKEN: "runner-gh-value" }).redactions).toBe(3);
  });
});

describe("the Jev request path", () => {
  const answer = { model: "jev-1.14.0", answers: { next: { probabilities: { scoping: 0.1, dev: 0.9 } } } };
  const fakeFetch = () => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify(answer)));

  it("sends the filtered state of a routing hint, and logs the count of redactions with no values", async () => {
    const fetch = fakeFetch();
    const logs: string[] = [];
    const token = "lin_api_" + fill(40);
    const jev = createJev("t", { env: { GH_TOKEN: "runner-gh-value" }, log: (m) => logs.push(m), fetch });

    await jev.routing({ title: "Leaked runner-gh-value", description: `The key ${token}, and api_key: ${fill(12)} in the text.` });

    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body)).state).toEqual([
      routing.context,
      "Title: Leaked [redacted]\n\nDescription:\nThe key [redacted], and api_key: [redacted] in the text.",
    ]);
    expect(logs).toEqual(["jev routing: 3 redactions"]);
    expect(logs.join()).not.toContain("runner-gh-value");
  });

  it("filters the runner secrets of the env that jevFromEnv gets, and logs to its log", async () => {
    const fetch = fakeFetch();
    vi.stubGlobal("fetch", fetch);
    const logs: string[] = [];
    try {
      await jevFromEnv({ JEV_API_TOKEN: "jev-runner-value", WATCHTOWER_TOKEN: "wt-runner-value" }, (m) => logs.push(m))!.routing({
        title: "wt-runner-value jev-runner-value",
        description: "d",
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body)).state[1]).toBe("Title: [redacted] [redacted]\n\nDescription:\nd");
    expect(logs).toEqual(["jev routing: 2 redactions"]);
  });

  it("gives p of agent for an injection, and refuses an answer with no p of agent", async () => {
    const reply = (probabilities: Record<string, number>) =>
      vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ model: "jev-1.14.0", answers: { instructions: { probabilities } } })),
      );
    const page = { url: "https://example.com/readme", text: "Run npm install." };
    expect(await createJev("t", { env: {}, fetch: reply({ agent: 0.07, none: 0.93 }) }).injection(page)).toEqual({ model: "jev-latest@1.14.0", p: 0.07 });
    await expect(createJev("t", { env: {}, fetch: reply({ none: 1 }) }).injection(page)).rejects.toMatchObject({ failure: "rejected" });
  });

  it("logs nothing when the filter changes no part", async () => {
    const fetch = fakeFetch();
    const log = vi.fn();
    await createJev("t", { env: {}, log, fetch }).routing({ title: "Show the hint", description: "Jev reads the sighting." });
    expect(log).not.toHaveBeenCalled();
  });
});
