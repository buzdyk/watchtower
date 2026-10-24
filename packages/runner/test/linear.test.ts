import { afterEach, describe, expect, it, vi } from "vitest";
import { createLinear } from "../src/linear.ts";

const node = {
  identifier: "WT-5",
  previousIdentifiers: [],
  title: "Ship it",
  description: null,
  updatedAt: "2026-10-06T00:00:00.000Z",
  completedAt: null,
  canceledAt: null,
  trashed: null,
  team: { key: "WT" },
  state: { name: "Todo" },
  parent: null,
  labels: { nodes: [] },
  attachments: { nodes: [] },
};

// A stand-in for the Linear GraphQL API. It records each request and sends this body.
function stubFetch(body: unknown) {
  const requests: { body: { query: string; variables: Record<string, unknown> }; init: RequestInit }[] = [];
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    requests.push({ body: JSON.parse(init.body as string), init });
    return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  return requests;
}

const page = (nodes: unknown[], pageInfo = { hasNextPage: false, endCursor: null as string | null }) => ({
  data: { issues: { nodes, pageInfo } },
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("listIssues", () => {
  it("asks for the issues of the teams since the cursor, archived ones too", async () => {
    const requests = stubFetch(page([node], { hasNextPage: true, endCursor: "c2" }));
    const linear = createLinear("lin_api_test");

    const res = await linear.listIssues({ teams: ["NS", "WT"], updatedSince: "2026-10-01T00:00:00.000Z", after: "c1" });

    const [{ body, init }] = requests as [(typeof requests)[0]];
    expect(new Headers(init.headers).get("Authorization")).toBe("lin_api_test");
    expect(body.variables).toEqual({
      filter: { team: { key: { in: ["NS", "WT"] } }, updatedAt: { gte: "2026-10-01T00:00:00.000Z" } },
      after: "c1",
    });
    expect(body.query).toContain("includeArchived: true");
    expect(body.query).toContain("previousIdentifiers");
    expect(res).toEqual({ issues: [expect.objectContaining({ key: "WT-5" })], next: "c2" });
  });

  it("asks for all the issues without a cursor, and gives no next page after the last one", async () => {
    const requests = stubFetch(page([node], { hasNextPage: false, endCursor: "c2" }));

    const res = await createLinear("lin_api_test").listIssues({ teams: ["WT"], updatedSince: null, after: null });

    expect(requests[0]!.body.variables).toEqual({ filter: { team: { key: { in: ["WT"] } } }, after: null });
    expect(res.next).toBeNull();
  });

  it("keeps an archived issue and skips a deleted one", async () => {
    const requests = stubFetch(
      page([
        { ...node, identifier: "WT-6", trashed: false },
        { ...node, identifier: "WT-7", trashed: true },
        node,
      ]),
    );

    const res = await createLinear("lin_api_test").listIssues({ teams: ["WT"], updatedSince: null, after: null });

    expect(requests[0]!.body.query).toMatch(/\btrashed\b/);
    expect(res.issues.map((i) => i.key)).toEqual(["WT-6", "WT-5"]);
  });

  it("throws when Linear sends errors", async () => {
    stubFetch({ errors: [{ message: "Field 'nope' does not exist" }] });
    await expect(
      createLinear("lin_api_test").listIssues({ teams: ["WT"], updatedSince: null, after: null }),
    ).rejects.toThrow("Linear could not list the issues");
  });

  it("stops the request when the signal aborts or the timeout passes", async () => {
    const fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))),
    );
    vi.stubGlobal("fetch", fetch);
    const input = { teams: ["WT"] as const, updatedSince: null, after: null };

    const stop = new AbortController();
    const aborted = createLinear("lin_api_test").listIssues({ ...input, signal: stop.signal });
    stop.abort();
    await expect(aborted).rejects.toThrow("Linear could not list the issues");

    await expect(createLinear("lin_api_test", { timeout: 10 }).listIssues(input)).rejects.toThrow(/timeout|timed out/i);
  });
});
