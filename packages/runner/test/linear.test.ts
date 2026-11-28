import { afterEach, describe, expect, it, vi } from "vitest";
import { createLinear, ofTeam, LinearDeletedIdError, LinearLastingError, LinearWorkspaceError } from "../src/linear.ts";
import { fakeLinear } from "./fakes.ts";

const node = {
  identifier: "WT-5",
  previousIdentifiers: [],
  title: "Ship it",
  description: null,
  createdAt: "2026-10-05T00:00:00.000Z",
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

describe("listBlockings", () => {
  const blocker = { identifier: "OPS-7", completedAt: null, canceledAt: "2026-10-03T00:00:00.000Z", trashed: null, state: { name: "Canceled" } };
  const blocked = { identifier: "WT-5", trashed: null, team: { key: "WT" } };
  const relations = (nodes: unknown[], pageInfo = { hasNextPage: false, endCursor: null as string | null }) => ({
    data: { issueRelations: { nodes, pageInfo } },
  });

  it("keeps the blocks relations to an issue of the teams, with a blocker of any team, also with a digit in the team key", async () => {
    const requests = stubFetch(
      relations(
        [
          { type: "blocks", issue: blocker, relatedIssue: blocked },
          { type: "related", issue: blocker, relatedIssue: blocked },
          { type: "blocks", issue: blocker, relatedIssue: { ...blocked, identifier: "NS-2", team: { key: "NS" } } },
          { type: "blocks", issue: blocked, relatedIssue: { identifier: "OPS-8", trashed: null, team: { key: "OPS" } } },
          { type: "blocks", issue: { ...blocker, trashed: true }, relatedIssue: blocked },
          { type: "blocks", issue: { ...blocker, identifier: "AB2-3" }, relatedIssue: blocked },
          { type: "blocks", issue: null, relatedIssue: blocked },
        ],
        { hasNextPage: true, endCursor: "c2" },
      ),
    );

    const res = await createLinear("lin_api_test").listBlockings({ teams: ["WT"], after: "c1" });

    expect(requests[0]!.body.variables).toEqual({ after: "c1" });
    expect(requests[0]!.body.query).toContain("issueRelations");
    expect(res).toEqual({
      blockings: [
        { issue: "WT-5", blocker: { key: "OPS-7", status: "Canceled", closedAt: "2026-10-03T00:00:00.000Z" } },
        { issue: "WT-5", blocker: { key: "AB2-3", status: "Canceled", closedAt: "2026-10-03T00:00:00.000Z" } },
      ],
      next: "c2",
    });
  });

  it("gives a completed blocker with no state an empty status and its completedAt", async () => {
    const completed = { ...blocker, completedAt: "2026-10-04T00:00:00.000Z", canceledAt: null, state: null };
    stubFetch(relations([{ type: "blocks", issue: completed, relatedIssue: blocked }]));

    const res = await createLinear("lin_api_test").listBlockings({ teams: ["WT"], after: null });

    expect(res.blockings).toEqual([{ issue: "WT-5", blocker: { key: "OPS-7", status: "", closedAt: "2026-10-04T00:00:00.000Z" } }]);
  });

  it("drops a relation to a deleted issue or to no issue", async () => {
    stubFetch(
      relations([
        { type: "blocks", issue: blocker, relatedIssue: { ...blocked, trashed: true } },
        { type: "blocks", issue: blocker, relatedIssue: null },
      ]),
    );

    expect((await createLinear("lin_api_test").listBlockings({ teams: ["WT"], after: null })).blockings).toEqual([]);
  });

  it("gives no next page after the last one", async () => {
    stubFetch(relations([], { hasNextPage: false, endCursor: "c2" }));
    expect(await createLinear("lin_api_test").listBlockings({ teams: ["WT"], after: null })).toEqual({ blockings: [], next: null });
  });

  it("throws when Linear sends a next page with no cursor", async () => {
    stubFetch(relations([], { hasNextPage: true, endCursor: null }));
    await expect(createLinear("lin_api_test").listBlockings({ teams: ["WT"], after: null })).rejects.toThrow(
      "Linear sent a next page of the relations with no cursor.",
    );
  });
});

// The sync of the Linear project of the team.
describe("the Linear project", () => {
  const P = "8b3f6a7e-1c2d-4e5f-9a0b-1c2d3e4f5a6b";
  const since = "2026-10-01T00:00:00.000Z";

  it("asks for the issues of the teams in the project, and gives the deleted issues of the project as gone", async () => {
    const requests = stubFetch(page([node, { ...node, identifier: "WT-7", previousIdentifiers: ["WT-3"], trashed: true }]));
    const res = await createLinear("lin_api_test").listIssues({ teams: ["WT"], updatedSince: since, after: null, project: P });
    expect(requests[0]!.body.variables).toEqual({
      filter: { team: { key: { in: ["WT"] } }, project: { id: { eq: P } }, updatedAt: { gte: since } },
      after: null,
    });
    expect(res).toEqual({ issues: [expect.objectContaining({ key: "WT-5" })], gone: ["WT-7", "WT-3"], next: "moved:" });
  });

  it("asks for all the issues of the teams in the project with no cursor", async () => {
    const requests = stubFetch(page([node]));
    const res = await createLinear("lin_api_test").listIssues({ teams: ["WT"], updatedSince: null, after: null, project: P });
    expect(requests[0]!.body.variables).toEqual({ filter: { team: { key: { in: ["WT"] } }, project: { id: { eq: P } } }, after: null });
    expect(res.next).toBeNull();
  });

  it("gives as gone the key and the previous keys of an issue of the teams out of the project, and the previous keys of an issue of another team", async () => {
    const requests = stubFetch(
      page(
        [
          { identifier: "WT-6", previousIdentifiers: ["WT-2"] },
          { identifier: "NS-4", previousIdentifiers: ["WT-8", "XY-1"] },
          { identifier: "NS-5", previousIdentifiers: [] },
        ],
        { hasNextPage: true, endCursor: "m2" },
      ),
    );
    const res = await createLinear("lin_api_test").listIssues({ teams: ["WT"], updatedSince: since, after: "moved:", project: P });
    const [{ body }] = requests as [(typeof requests)[0]];
    expect(body.variables).toEqual({
      filter: { or: [{ team: { key: { nin: ["WT"] } } }, { project: { null: true } }, { project: { id: { neq: P } } }], updatedAt: { gte: since } },
      after: null,
    });
    expect(body.query).toContain("includeArchived: true");
    expect(body.query).toMatch(/nodes \{ identifier previousIdentifiers \}/);
    expect(res).toEqual({ issues: [], gone: ["WT-6", "WT-2", "WT-8"], next: "moved:m2" });
  });

  it("keeps only the relations that block an issue of the teams in the project", async () => {
    const blocker = { identifier: "OPS-7", completedAt: null, canceledAt: null, trashed: null, state: { name: "Todo" } };
    const requests = stubFetch({
      data: {
        issueRelations: {
          nodes: [
            { type: "blocks", issue: blocker, relatedIssue: { identifier: "WT-5", trashed: null, team: { key: "WT" }, project: { id: P } } },
            { type: "blocks", issue: blocker, relatedIssue: { identifier: "WT-6", trashed: null, team: { key: "WT" }, project: { id: "other" } } },
            { type: "blocks", issue: blocker, relatedIssue: { identifier: "WT-7", trashed: null, team: { key: "WT" }, project: null } },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    });
    const res = await createLinear("lin_api_test").listBlockings({ teams: ["WT"], after: null, project: P });
    expect(requests[0]!.body.query).toMatch(/relatedIssue \{ identifier trashed team \{ key \} project \{ id \} \}/);
    expect(res.blockings.map((b) => b.issue)).toEqual(["WT-5"]);
  });

  it("asks for no project of the relations without a project", async () => {
    const requests = stubFetch({ data: { issueRelations: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } });
    await createLinear("lin_api_test").listBlockings({ teams: ["WT"], after: null });
    expect(requests[0]!.body.query).not.toContain("project");
  });

  const projects = (nodes: unknown[]) => ({ data: { projects: { nodes } } });

  it("resolves a project ID, a slug ID and the last part of the project URL to the ID of a project of the team", async () => {
    const found = projects([{ id: P, teams: { nodes: [{ key: "NS" }, { key: "WT" }] } }]);
    const requests = stubFetch(found);
    expect(await createLinear("lin_api_test").resolveProject("WT", P.toUpperCase())).toBe(P);
    expect(requests[0]!.body.variables).toEqual({ filter: { id: { eq: P.toUpperCase() } } });
    expect(await createLinear("lin_api_test").resolveProject("WT", "5f0c1a2b3c4d")).toBe(P);
    expect(requests[1]!.body.variables).toEqual({ filter: { slugId: { eq: "5f0c1a2b3c4d" } } });
    expect(requests[1]!.body.query).toContain("teams");
    expect(await createLinear("lin_api_test").resolveProject("WT", "nest-scout-5dbb4cfb2f03")).toBe(P);
    expect(requests[2]!.body.variables).toEqual({ filter: { slugId: { eq: "5dbb4cfb2f03" } } });
  });

  it("resolves the project URL, with a page after the part of the project, to the ID of a project of the team", async () => {
    const requests = stubFetch(projects([{ id: P, teams: { nodes: [{ key: "WT" }] } }]));
    expect(await createLinear("lin_api_test").resolveProject("WT", "https://linear.app/ws/project/nest-scout-5dbb4cfb2f03/overview")).toBe(P);
    expect(requests[0]!.body.variables).toEqual({ filter: { slugId: { eq: "5dbb4cfb2f03" } } });
  });

  it("throws when Linear gives no project, or a project that is not of the team", async () => {
    stubFetch(projects([]));
    await expect(createLinear("lin_api_test").resolveProject("WT", "nope")).rejects.toThrow("Linear has no project nope in team WT.");
    stubFetch(projects([{ id: P, teams: { nodes: [{ key: "NS" }] } }]));
    await expect(createLinear("lin_api_test").resolveProject("WT", P)).rejects.toThrow(`Linear has no project ${P} in team WT.`);
  });

  it("creates the issue in the project", async () => {
    const bodies = [
      { data: { issues: { nodes: [] }, teams: { nodes: [{ id: "team-wt", states: { nodes: [{ id: "state-backlog" }] } }] } } },
      { data: { issueCreate: { success: true, issue: { identifier: "WT-200" } } } },
    ];
    const requests: { query: string; variables: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        requests.push(JSON.parse(init.body as string));
        return new Response(JSON.stringify(bodies[requests.length - 1]), { headers: { "Content-Type": "application/json" } });
      }),
    );
    const input = { id: "0b6c2d7e-9a1f-4c3b-8e5d-2f4a6b8c0d1e", team: "WT", title: "T", description: "D", status: "Backlog", project: P };
    expect(await createLinear("lin_api_test").createIssue(input)).toBe("WT-200");
    expect(requests[1]!.variables.input).toMatchObject({ teamId: "team-wt", projectId: P });
  });

  it("ofTeam puts each new issue of the team in the resolved project, and no other issue", async () => {
    const linear = fakeLinear();
    const ref = { value: "5f0c1a2b3c4d" as string | null };
    linear.resolveProject.mockResolvedValue(P);
    const port = ofTeam(linear, "WT", () => ({ linearTeam: null, linearProject: ref.value }));
    const input = { id: "i1", team: "WT", title: "T", description: "D", status: "Backlog" };
    await port.createIssue(input);
    expect(linear.resolveProject).toHaveBeenCalledWith("WT", "5f0c1a2b3c4d");
    expect(linear.createIssue).toHaveBeenLastCalledWith({ ...input, project: P });
    await port.createIssue({ ...input, id: "i2", team: "NS" });
    expect(linear.createIssue).toHaveBeenLastCalledWith({ ...input, id: "i2", team: "NS" });
    ref.value = null;
    await port.createIssue({ ...input, id: "i3" });
    expect(linear.createIssue).toHaveBeenLastCalledWith({ ...input, id: "i3" });
    expect(linear.resolveProject).toHaveBeenCalledTimes(1);
    // A ref that is not a project of the team fails the create, and creates nothing.
    ref.value = "nope";
    linear.resolveProject.mockRejectedValueOnce(new Error("Linear has no project nope in team WT."));
    await expect(port.createIssue({ ...input, id: "i4" })).rejects.toThrow("Linear has no project nope in team WT.");
    expect(linear.createIssue).toHaveBeenCalledTimes(3);
  });

  // Watch Tower team NS with Linear team DEV: an input of NS (an extraction, the test issue) or of DEV (a child of an epic
  // that Linear gives) goes to DEV, in the project of DEV. linear_team is read at each call.
  it("ofTeam sends each new issue of the team to the Linear team of the settings, with its project", async () => {
    const linear = fakeLinear();
    const scope = { linearTeam: "DEV" as string | null, linearProject: "slug-p" as string | null };
    linear.resolveProject.mockResolvedValue(P);
    const port = ofTeam(linear, "NS", () => scope);
    const input = { id: "i1", team: "NS", title: "T", description: "D", status: "Backlog" };
    await port.createIssue(input);
    expect(linear.resolveProject).toHaveBeenLastCalledWith("DEV", "slug-p");
    expect(linear.createIssue).toHaveBeenLastCalledWith({ ...input, team: "DEV", project: P });
    await port.createIssue({ ...input, id: "i2", team: "DEV", parent: "DEV-1" });
    expect(linear.createIssue).toHaveBeenLastCalledWith({ ...input, id: "i2", team: "DEV", parent: "DEV-1", project: P });
    // An issue of another team goes as it is.
    await port.createIssue({ ...input, id: "i3", team: "WT" });
    expect(linear.createIssue).toHaveBeenLastCalledWith({ ...input, id: "i3", team: "WT" });
    scope.linearProject = null;
    await port.createIssue({ ...input, id: "i4" });
    expect(linear.createIssue).toHaveBeenLastCalledWith({ ...input, id: "i4", team: "DEV" });
    scope.linearTeam = "OPS";
    await port.createIssue({ ...input, id: "i5" });
    expect(linear.createIssue).toHaveBeenLastCalledWith({ ...input, id: "i5", team: "OPS" });
    expect(linear.resolveProject).toHaveBeenCalledTimes(2);
  });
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
    expect(body.query).toContain("createdAt");
    expect(res).toEqual({
      issues: [expect.objectContaining({ key: "WT-5", createdAt: "2026-10-05T00:00:00.000Z" })],
      gone: [],
      next: "c2",
    });
  });

  it("asks for all the issues without a cursor, and gives no next page after the last one", async () => {
    const requests = stubFetch(page([node], { hasNextPage: false, endCursor: "c2" }));

    const res = await createLinear("lin_api_test").listIssues({ teams: ["WT"], updatedSince: null, after: null });

    expect(requests[0]!.body.variables).toEqual({ filter: { team: { key: { in: ["WT"] } } }, after: null });
    expect(res.next).toBeNull();
    expect(res.gone).toEqual([]);
  });

  it("gives the keys with a team prefix of the deleted issues of the teams, since the cursor", async () => {
    stubFetch(
      page([
        node,
        { ...node, identifier: "WT-7", previousIdentifiers: ["NS-2", "XY-1", "WT-3"], trashed: true },
        { ...node, identifier: "NS-8", previousIdentifiers: ["AB2-3"], team: { key: "NS" }, trashed: true },
      ]),
    );

    const res = await createLinear("lin_api_test").listIssues({
      teams: ["NS", "WT"],
      updatedSince: "2026-10-01T00:00:00.000Z",
      after: null,
    });

    expect(res.issues.map((i) => i.key)).toEqual(["WT-5"]);
    expect(res.gone).toEqual(["WT-7", "NS-2", "WT-3", "NS-8"]);
  });

  it("goes on to the issues of the other teams after the last page of the teams, since the cursor", async () => {
    stubFetch(page([node], { hasNextPage: false, endCursor: "c2" }));

    const res = await createLinear("lin_api_test").listIssues({ teams: ["WT"], updatedSince: "2026-10-01T00:00:00.000Z", after: "c1" });

    expect(res.next).toBe("moved:");
  });

  it("gives the keys with a team prefix of the issues that moved out, with only their previous keys", async () => {
    const requests = stubFetch(
      page(
        [
          { previousIdentifiers: ["WT-8", "AB2-3", "NS-4"] },
          { previousIdentifiers: ["XY-1", "AB2-3"] },
          { previousIdentifiers: [] },
        ],
        { hasNextPage: true, endCursor: "m2" },
      ),
    );
    const linear = createLinear("lin_api_test");

    const res = await linear.listIssues({ teams: ["NS", "WT"], updatedSince: "2026-10-01T00:00:00.000Z", after: "moved:" });

    const [{ body }] = requests as [(typeof requests)[0]];
    expect(body.variables).toEqual({
      filter: { team: { key: { nin: ["NS", "WT"] } }, updatedAt: { gte: "2026-10-01T00:00:00.000Z" } },
      after: null,
    });
    expect(body.query).toContain("includeArchived: true");
    expect(body.query).toMatch(/nodes \{ previousIdentifiers \}/);
    expect(res).toEqual({ issues: [], gone: ["WT-8", "NS-4"], next: "moved:m2" });
  });

  it("asks for the next page of the other teams, and gives no next page after the last one", async () => {
    const requests = stubFetch(page([{ previousIdentifiers: ["WT-1", "NS-1"] }], { hasNextPage: false, endCursor: "m3" }));

    const res = await createLinear("lin_api_test").listIssues({ teams: ["WT"], updatedSince: "2026-10-01T00:00:00.000Z", after: "moved:m2" });

    expect(requests[0]!.body.variables).toEqual({
      filter: { team: { key: { nin: ["WT"] } }, updatedAt: { gte: "2026-10-01T00:00:00.000Z" } },
      after: "m2",
    });
    expect(res).toEqual({ issues: [], gone: ["WT-1"], next: null });
  });

  it("keeps an archived issue and skips a deleted one, with no gone keys without a cursor", async () => {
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
    expect(res.gone).toEqual([]);
  });

  it("throws when Linear sends errors", async () => {
    stubFetch({ errors: [{ message: "Field 'nope' does not exist" }] });
    await expect(
      createLinear("lin_api_test").listIssues({ teams: ["WT"], updatedSince: null, after: null }),
    ).rejects.toThrow("Linear could not list the issues");
  });

  it("throws when Linear sends a next page with no cursor, of the teams and of the other teams", async () => {
    const linear = createLinear("lin_api_test");
    stubFetch(page([node], { hasNextPage: true, endCursor: null }));
    await expect(linear.listIssues({ teams: ["WT"], updatedSince: "2026-10-01T00:00:00.000Z", after: null })).rejects.toThrow(
      "Linear sent a next page of the issues with no cursor.",
    );
    stubFetch(page([{ previousIdentifiers: ["WT-1"] }], { hasNextPage: true, endCursor: null }));
    await expect(linear.listIssues({ teams: ["WT"], updatedSince: "2026-10-01T00:00:00.000Z", after: "moved:" })).rejects.toThrow(
      "Linear sent a next page of the issues of the other teams with no cursor.",
    );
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

describe("listStatusSpans", () => {
  const span = (status: string, startedAt: string, endedAt: string | null) => ({ startedAt, endedAt, state: { name: status } });
  const history = (nodes: unknown[], pageInfo = { hasNextPage: false, endCursor: null as string | null }) => ({ nodes, pageInfo });
  const issue = (identifier: string, stateHistory: unknown, trashed: boolean | null = null) => ({
    identifier,
    createdAt: "2026-10-01T00:00:00Z",
    trashed,
    stateHistory,
  });
  // A stand-in for Linear that sends the bodies in order, one for each request.
  function stubSeq(...bodies: unknown[]) {
    const requests: { query: string; variables: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        requests.push(JSON.parse(init.body as string));
        return new Response(JSON.stringify(bodies[requests.length - 1]), { headers: { "Content-Type": "application/json" } });
      }),
    );
    return requests;
  }

  it("reads the spans of the keys of the team in one request, oldest first, and leaves out a deleted issue and other keys", async () => {
    const requests = stubSeq({
      data: {
        issues: {
          nodes: [
            issue(
              "WT-5",
              history([
                span("In Progress", "2026-10-02T00:00:00Z", null),
                span("Todo", "2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z"),
              ]),
            ),
            issue("WT-6", history([span("Todo", "2026-10-01T00:00:00Z", null)]), true),
            issue("WT-8", history([span("Todo", "2026-10-01T00:00:00Z", null)])),
          ],
        },
      },
    });

    const res = await createLinear("lin_api_test").listStatusSpans({ team: "WT", keys: ["WT-5", "WT-6", "WT-7", "NS-1"] });

    expect(requests).toHaveLength(1);
    expect(requests[0]!.query).toContain("stateHistory(first: 50)");
    expect(requests[0]!.variables).toEqual({ filter: { team: { key: { eq: "WT" } }, number: { in: [5, 6, 7] } } });
    expect(res).toEqual([
      {
        key: "WT-5",
        createdAt: "2026-10-01T00:00:00Z",
        statusSpans: [
          { status: "Todo", startedAt: "2026-10-01T00:00:00.000Z", endedAt: "2026-10-02T00:00:00.000Z" },
          { status: "In Progress", startedAt: "2026-10-02T00:00:00.000Z", endedAt: null },
        ],
      },
    ]);
  });

  it("gives one span with a null endedAt for an issue with one status since its creation", async () => {
    stubSeq({ data: { issues: { nodes: [issue("WT-5", history([span("Backlog", "2026-10-01T00:00:00Z", null)]))] } } });
    const [res] = await createLinear("lin_api_test").listStatusSpans({ team: "WT", keys: ["WT-5"] });
    expect(res!.statusSpans).toEqual([{ status: "Backlog", startedAt: "2026-10-01T00:00:00.000Z", endedAt: null }]);
  });

  it("gives a null status for a span with no state", async () => {
    const node = { startedAt: "2026-10-01T00:00:00Z", endedAt: null, state: null };
    stubSeq({ data: { issues: { nodes: [issue("WT-5", history([node]))] } } });
    const [res] = await createLinear("lin_api_test").listStatusSpans({ team: "WT", keys: ["WT-5"] });
    expect(res!.statusSpans).toEqual([{ status: null, startedAt: "2026-10-01T00:00:00.000Z", endedAt: null }]);
  });

  it("reads the next pages of an issue with more than 50 spans", async () => {
    const requests = stubSeq(
      { data: { issues: { nodes: [issue("WT-5", history([span("Todo", "2026-10-01T00:00:00Z", "2026-10-02T00:00:00Z")], { hasNextPage: true, endCursor: "s1" }))] } } },
      { data: { issue: { stateHistory: history([span("Done", "2026-10-02T00:00:00Z", null)]) } } },
    );
    const [res] = await createLinear("lin_api_test").listStatusSpans({ team: "WT", keys: ["WT-5"] });
    expect(requests[1]!.variables).toEqual({ key: "WT-5", after: "s1" });
    expect(res!.statusSpans.map((s) => s.status)).toEqual(["Todo", "Done"]);
  });

  it("sends no request for no key of the team", async () => {
    const requests = stubSeq();
    expect(await createLinear("lin_api_test").listStatusSpans({ team: "WT", keys: ["NS-1"] })).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("puts the span with no endedAt last, and the earlier endedAt first, among spans with the same startedAt", async () => {
    const at = "2026-10-01T00:00:00Z";
    stubSeq({
      data: {
        issues: {
          nodes: [
            issue(
              "WT-5",
              history([span("Doing", at, null), span("Review", at, "2026-10-03T00:00:00Z"), span("Todo", at, "2026-10-02T00:00:00Z")]),
            ),
          ],
        },
      },
    });
    const [res] = await createLinear("lin_api_test").listStatusSpans({ team: "WT", keys: ["WT-5"] });
    expect(res!.statusSpans.map((s) => s.status)).toEqual(["Todo", "Review", "Doing"]);
  });

  it("throws when Linear sends an error or a rate limit", async () => {
    const linear = createLinear("lin_api_test");
    stubSeq({ errors: [{ message: "Rate limited", extensions: { type: "ratelimited" } }] });
    await expect(linear.listStatusSpans({ team: "WT", keys: ["WT-5"] })).rejects.toThrow("Linear could not list the status spans: Rate limited");
    stubSeq({ errors: [{ message: "Field 'nope' does not exist" }] });
    await expect(linear.listStatusSpans({ team: "WT", keys: ["WT-5"] })).rejects.toThrow(
      "Linear could not list the status spans: Field 'nope' does not exist",
    );
  });

  it("throws when Linear sends no issue on a next page of spans", async () => {
    stubSeq(
      { data: { issues: { nodes: [issue("WT-5", history([span("Todo", "2026-10-01T00:00:00Z", null)], { hasNextPage: true, endCursor: "s1" }))] } } },
      { data: { issue: null } },
    );
    await expect(createLinear("lin_api_test").listStatusSpans({ team: "WT", keys: ["WT-5"] })).rejects.toThrow("Linear sent no issue WT-5.");
  });

  it("throws when Linear sends a next page of spans with no cursor", async () => {
    const linear = createLinear("lin_api_test");
    const first = (pageInfo: { hasNextPage: boolean; endCursor: string | null }) => ({
      data: { issues: { nodes: [issue("WT-5", history([span("Todo", "2026-10-01T00:00:00Z", null)], pageInfo))] } },
    });
    stubSeq(first({ hasNextPage: true, endCursor: null }));
    await expect(linear.listStatusSpans({ team: "WT", keys: ["WT-5"] })).rejects.toThrow(
      "Linear sent a next page of the status spans of WT-5 with no cursor.",
    );
    stubSeq(first({ hasNextPage: true, endCursor: "s1" }), { data: { issue: { stateHistory: history([], { hasNextPage: true, endCursor: null }) } } });
    await expect(linear.listStatusSpans({ team: "WT", keys: ["WT-5"] })).rejects.toThrow(
      "Linear sent a next page of the status spans of WT-5 with no cursor.",
    );
  });

  it("throws for more than 50 keys, before any request", async () => {
    const requests = stubSeq();
    const keys = Array.from({ length: 51 }, (_, i) => `WT-${i + 1}`);
    await expect(createLinear("lin_api_test").listStatusSpans({ team: "WT", keys })).rejects.toThrow(
      "listStatusSpans takes at most 50 keys.",
    );
    expect(requests).toEqual([]);
  });
});

describe("createIssue", () => {
  const input = {
    id: "0b6c2d7e-9a1f-4c3b-8e5d-2f4a6b8c0d1e",
    team: "WT" as const,
    title: "Retry the sync",
    description: "It stops after one error.",
    status: "Backlog",
  };
  const lookup = (issues: unknown[], states: unknown[] = [{ id: "state-backlog" }]) => ({
    data: { issues: { nodes: issues }, teams: { nodes: [{ id: "team-wt", states: { nodes: states } }] } },
  });

  // A stand-in for Linear that sends the lookup body first, then the issueCreate body.
  function stubLinear(...bodies: unknown[]) {
    const requests: { query: string; variables: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        requests.push(JSON.parse(init.body as string));
        return new Response(JSON.stringify(bodies[requests.length - 1]), {
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    return requests;
  }

  it("creates the issue with the id in the state of the team, and returns its key", async () => {
    const requests = stubLinear(lookup([]), {
      data: { issueCreate: { success: true, issue: { identifier: "WT-200" } } },
    });
    expect(await createLinear("lin_api_test").createIssue(input)).toBe("WT-200");
    expect(requests).toHaveLength(2);
    expect(requests[0]!.variables).toEqual({
      issue: { id: { eq: input.id } },
      team: { key: { eq: "WT" } },
      state: { name: { eq: "Backlog" } },
    });
    expect(requests[1]!.query).toContain("issueCreate");
    expect(requests[1]!.variables).toEqual({
      input: {
        id: input.id,
        teamId: "team-wt",
        title: "Retry the sync",
        description: "It stops after one error.",
        stateId: "state-backlog",
      },
    });
  });

  it("creates the issue under the parent", async () => {
    const requests = stubLinear(lookup([]), { data: { issue: { id: "uuid-wt-5" } } }, {
      data: { issueCreate: { success: true, issue: { identifier: "WT-200" } } },
    });
    expect(await createLinear("lin_api_test").createIssue({ ...input, parent: "WT-5" })).toBe("WT-200");
    expect(requests[1]!.variables).toEqual({ key: "WT-5" });
    expect(requests[2]!.variables.input).toMatchObject({ parentId: "uuid-wt-5", stateId: "state-backlog" });
  });

  it("returns the key of the issue with the id, and creates no issue", async () => {
    const requests = stubLinear(lookup([{ identifier: "WT-200", trashed: false }]));
    expect(await createLinear("lin_api_test").createIssue(input)).toBe("WT-200");
    expect(requests).toHaveLength(1);
    expect(requests.some((r) => r.query.includes("issueCreate"))).toBe(false);
  });

  it("throws a lasting error of the deleted id and creates no issue when the issue with the id is deleted", async () => {
    const requests = stubLinear(lookup([{ identifier: "WT-200", trashed: true }]));
    const err = await createLinear("lin_api_test").createIssue(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinearDeletedIdError);
    expect(err).toBeInstanceOf(LinearLastingError);
    expect(err).toHaveProperty(
      "message",
      'Linear could not create the issue "Retry the sync": WT-200 has this id and is deleted.',
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]!.query).toMatch(/nodes \{ identifier trashed \}/);
  });

  it("throws and creates no issue when the lookup fails", async () => {
    const requests = stubLinear({ errors: [{ message: "Rate limited" }] });
    await expect(createLinear("lin_api_test").createIssue(input)).rejects.toThrow("Linear could not look up the issue");
    expect(requests).toHaveLength(1);
  });

  it("throws a lasting error when the team has no Backlog state", async () => {
    const requests = stubLinear(lookup([], []));
    const err = await createLinear("lin_api_test").createIssue(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinearLastingError);
    expect(err).toHaveProperty("message", 'Linear team WT has no status "Backlog".');
    expect(requests).toHaveLength(1);
  });

  it("throws a lasting error when Linear has no team with the key", async () => {
    stubLinear({ data: { issues: { nodes: [] }, teams: { nodes: [] } } });
    const err = await createLinear("lin_api_test").createIssue(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinearLastingError);
    expect(err).toHaveProperty("message", "Linear has no team WT.");
  });

  it.each([
    [
      "a token that Linear does not know",
      401,
      {
        errors: [
          {
            message: "Authentication required, not authenticated",
            extensions: {
              type: "authentication error",
              code: "AUTHENTICATION_ERROR",
              userPresentableMessage: "You need to authenticate to access this operation.",
            },
          },
        ],
      },
    ],
    ["a 401 without a body", 401, {}],
    [
      "an authentication error",
      200,
      { errors: [{ message: "Authentication required", extensions: { type: "authentication error" } }] },
    ],
    ["a 403", 403, {}],
    ["a token without write access", 200, { errors: [{ message: "Forbidden", extensions: { type: "forbidden" } }] }],
    ["input that Linear rejects", 200, { errors: [{ message: "Bad title", extensions: { type: "invalid input" } }] }],
    [
      "a workspace over the issue limit of its plan",
      200,
      { errors: [{ message: "Usage limit exceeded", extensions: { type: "usage limit exceeded" } }] },
    ],
  ])("throws a lasting error for %s", async (_name, status, body) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })),
    );
    const err = await createLinear("lin_api_test").createIssue(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinearLastingError);
    expect(err).toHaveProperty("message", expect.stringContaining("Linear could not look up the issue"));
  });

  it("throws an error that is not lasting for a 408 from a proxy", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Request Timeout", { status: 408, headers: { "Content-Type": "text/plain" } })),
    );
    const err = await createLinear("lin_api_test").createIssue(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(LinearLastingError);
  });

  it("throws an error that is not lasting when Linear is rate limited or down", async () => {
    stubLinear({ errors: [{ message: "Rate limited", extensions: { type: "ratelimited" } }] });
    const err = await createLinear("lin_api_test").createIssue(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(LinearLastingError);
  });

  it("throws when Linear does not create the issue", async () => {
    stubLinear(lookup([]), { data: { issueCreate: { success: false, issue: null } } });
    await expect(createLinear("lin_api_test").createIssue(input)).rejects.toThrow("Linear did not create the issue");
  });

  it.each([
    ["the lookup", 0],
    ["the issueCreate", 1],
  ])("stops %s request when the timeout passes", async (_name, hung) => {
    let sent = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => {
        if (sent++ < hung) {
          return Promise.resolve(new Response(JSON.stringify(lookup([])), { headers: { "Content-Type": "application/json" } }));
        }
        return new Promise<Response>((_, reject) =>
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason)),
        );
      }),
    );
    await expect(createLinear("lin_api_test", { timeout: 10 }).createIssue(input)).rejects.toThrow(
      /timeout|timed out/i,
    );
    expect(sent).toBe(hung + 1);
  });

  describe("findIssue", () => {
    it("finds the issue with the id, also an archived one", async () => {
      const requests = stubLinear({ data: { issues: { nodes: [{ identifier: "WT-200", trashed: false }] } } });
      expect(await createLinear("lin_api_test").findIssue(input.id)).toBe("WT-200");
      expect(requests).toEqual([
        { query: expect.stringContaining("includeArchived: true"), variables: { issue: { id: { eq: input.id } } } },
      ]);
    });

    it("gives null when Linear has no issue with the id, or the issue is deleted", async () => {
      stubLinear({ data: { issues: { nodes: [] } } }, { data: { issues: { nodes: [{ identifier: "WT-200", trashed: true }] } } });
      const linear = createLinear("lin_api_test");
      expect(await linear.findIssue(input.id)).toBeNull();
      expect(await linear.findIssue(input.id)).toBeNull();
    });

    it("throws when the lookup fails", async () => {
      stubLinear({ errors: [{ message: "Rate limited", extensions: { type: "ratelimited" } }] });
      await expect(createLinear("lin_api_test").findIssue(input.id)).rejects.toThrow("Linear could not look up the issue");
    });
  });
});

describe("blockers", () => {
  it("reads every page of the blocks relations, with the status of each blocker, and skips the others", async () => {
    const bodies = [
      {
        data: {
          issue: {
            id: "uuid-wt-7",
            updatedAt: "2026-10-06T00:00:00.000Z",
            inverseRelations: {
              nodes: [
                { type: "blocks", issue: { identifier: "WT-5", completedAt: null, canceledAt: null, trashed: null, state: { name: "In Review" } } },
                { type: "related", issue: { identifier: "WT-6", completedAt: null, canceledAt: null, trashed: null, state: { name: "Todo" } } },
                { type: "blocks", issue: { identifier: "WT-9", completedAt: null, canceledAt: null, trashed: true, state: { name: "Todo" } } },
              ],
              pageInfo: { hasNextPage: true, endCursor: "c2" },
            },
          },
        },
      },
      {
        data: {
          issue: {
            id: "uuid-wt-7",
            updatedAt: "2026-10-06T00:00:00.000Z",
            inverseRelations: {
              nodes: [
                { type: "blocks", issue: { identifier: "NS-3", completedAt: "2026-10-05T00:00:00.000Z", canceledAt: null, trashed: null, state: { name: "Done" } } },
                { type: "blocks", issue: { identifier: "WT-4", completedAt: null, canceledAt: "2026-10-04T00:00:00.000Z", trashed: null, state: { name: "Won't do" } } },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    ];
    const requests: { query: string; variables: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        requests.push(JSON.parse(init.body as string));
        return new Response(JSON.stringify(bodies[requests.length - 1]), { headers: { "Content-Type": "application/json" } });
      }),
    );
    expect(await createLinear("lin_api_test").blockers("WT-7")).toEqual([
      { key: "WT-5", status: "In Review", closedAt: null },
      { key: "NS-3", status: "Done", closedAt: "2026-10-05T00:00:00.000Z" },
      // A canceled issue has no completedAt. Its canceledAt closes it, also in a status with another name.
      { key: "WT-4", status: "Won't do", closedAt: "2026-10-04T00:00:00.000Z" },
    ]);
    expect(requests.map((r) => r.variables)).toEqual([
      { key: "WT-7", after: null },
      { key: "WT-7", after: "c2" },
    ]);
  });

  it("throws when Linear sends no issue", async () => {
    stubFetch({ data: { issue: null } });
    await expect(createLinear("lin_api_test").blockers("WT-7")).rejects.toThrow("Linear sent no issue WT-7.");
  });

  it("throws when Linear sends a next page with no cursor", async () => {
    stubFetch({
      data: { issue: { id: "uuid-wt-7", updatedAt: "2026-10-06T00:00:00.000Z", inverseRelations: { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } } } },
    });
    await expect(createLinear("lin_api_test").blockers("WT-7")).rejects.toThrow(
      "Linear sent a next page of the blockers of WT-7 with no cursor.",
    );
  });
});

describe("setBlockedBy", () => {
  // Sends the bodies in order, as Linear would.
  function stubLinear(...bodies: unknown[]) {
    const requests: { query: string; variables: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        requests.push(JSON.parse(init.body as string));
        return new Response(JSON.stringify(bodies[requests.length - 1]), {
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    return requests;
  }
  const blockers = (nodes: unknown[], pageInfo = { hasNextPage: false, endCursor: null as string | null }) => ({
    data: { issue: { id: "uuid-wt-7", updatedAt: "2026-10-06T00:00:00.000Z", inverseRelations: { nodes, pageInfo } } },
  });

  it("reads every page of the relations, and makes no relation that a later page has", async () => {
    const requests = stubLinear(
      blockers([{ type: "related", issue: { identifier: "WT-6" } }], { hasNextPage: true, endCursor: "c2" }),
      blockers([{ type: "blocks", issue: { identifier: "WT-5" } }]),
    );
    expect(await createLinear("lin_api_test").setBlockedBy("WT-7", ["WT-5"])).toBe("2026-10-06T00:00:00.000Z");
    expect(requests.map((r) => r.variables)).toEqual([
      { key: "WT-7", after: null },
      { key: "WT-7", after: "c2" },
    ]);
  });

  it("makes each blocker that has no blocks relation block the issue", async () => {
    const requests = stubLinear(
      blockers([
        { type: "blocks", issue: { identifier: "WT-5" } },
        { type: "related", issue: { identifier: "WT-6" } },
      ]),
      { data: { issue: { id: "uuid-wt-6" } } },
      { data: { issueRelationCreate: { success: true, issueRelation: { relatedIssue: { updatedAt: "2026-10-07T00:00:00.000Z" } } } } },
    );
    // The updatedAt of WT-7 after the new relation.
    expect(await createLinear("lin_api_test").setBlockedBy("WT-7", ["WT-5", "WT-6"])).toBe("2026-10-07T00:00:00.000Z");
    expect(requests).toHaveLength(3);
    expect(requests[1]!.variables).toEqual({ key: "WT-6" });
    expect(requests[2]!.variables).toEqual({
      input: { issueId: "uuid-wt-6", relatedIssueId: "uuid-wt-7", type: "blocks" },
    });
  });

  it("throws when Linear does not make the relation", async () => {
    stubLinear(blockers([]), { data: { issue: { id: "uuid-wt-6" } } }, {
      data: { issueRelationCreate: { success: false } },
    });
    await expect(createLinear("lin_api_test").setBlockedBy("WT-7", ["WT-6"])).rejects.toThrow(
      "Linear did not make WT-6 block WT-7.",
    );
  });

  it("throws when Linear sends a next page with no cursor, before it makes a relation", async () => {
    const requests = stubLinear(blockers([], { hasNextPage: true, endCursor: null }), blockers([]));
    await expect(createLinear("lin_api_test").setBlockedBy("WT-7", ["WT-6"])).rejects.toThrow(
      "Linear sent a next page of the blockers of WT-7 with no cursor.",
    );
    expect(requests).toHaveLength(1);
    expect(requests.some((r) => r.query.includes("issueRelationCreate"))).toBe(false);
  });
});

describe("setDescription", () => {
  it("changes the description and the title, and returns the updatedAt and the text that Linear stored", async () => {
    // Linear stores other Markdown than it got: the "*" list marker becomes "-".
    const issue = { updatedAt: "2026-10-07T00:00:00.000Z", title: "Ship it", description: "## What\n- Run" };
    const bodies = [{ data: { issue: { id: "uuid-wt-7" } } }, { data: { issueUpdate: { success: true, issue } } }];
    const requests: { query: string; variables: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        requests.push(JSON.parse(init.body as string));
        return new Response(JSON.stringify(bodies[requests.length - 1]), { headers: { "Content-Type": "application/json" } });
      }),
    );
    expect(await createLinear("lin_api_test").setDescription("WT-7", "## What\n* Run", "Ship it")).toEqual(issue);
    expect(requests[1]!.query).toContain("issue { updatedAt title description }");
    expect(requests[1]!.variables).toEqual({ id: "uuid-wt-7", input: { description: "## What\n* Run", title: "Ship it" } });
  });

  it("returns an empty description when Linear stored none", async () => {
    const issue = { updatedAt: "2026-10-07T00:00:00.000Z", title: "Ship it", description: null };
    const bodies = [{ data: { issue: { id: "uuid-wt-7" } } }, { data: { issueUpdate: { success: true, issue } } }];
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(bodies[n++]), { headers: { "Content-Type": "application/json" } })),
    );
    expect(await createLinear("lin_api_test").setDescription("WT-7", "")).toEqual({ ...issue, description: "" });
  });
});

// A stand-in for Linear that sends the bodies in order.
function stubLinear(...bodies: unknown[]) {
  const requests: { query: string; variables: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(init.body as string));
      return new Response(JSON.stringify(bodies[requests.length - 1]), { headers: { "Content-Type": "application/json" } });
    }),
  );
  return requests;
}

// A stand-in for Linear that never answers. The fetch rejects only when its signal aborts.
function stubStalled() {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))),
    ),
  );
}

describe("setStatus", () => {
  const found = { data: { issue: { id: "uuid-wt-7", team: { key: "WT", states: { nodes: [{ id: "state-todo" }] } } } } };

  it("moves the issue to the state of its team with the name, and returns the updatedAt after the change", async () => {
    const requests = stubLinear(found, {
      data: { issueUpdate: { success: true, issue: { updatedAt: "2026-10-07T00:00:00Z" } } },
    });
    expect(await createLinear("lin_api_test").setStatus("WT-7", "Todo")).toBe("2026-10-07T00:00:00.000Z");
    expect(requests).toHaveLength(2);
    expect(requests[0]!.query).toContain("states(filter: { name: { eq: $name } })");
    expect(requests[0]!.variables).toEqual({ key: "WT-7", name: "Todo" });
    expect(requests[1]!.query).toMatch(/issueUpdate\(id: \$id, input: \$input\)/);
    expect(requests[1]!.variables).toEqual({ id: "uuid-wt-7", input: { stateId: "state-todo" } });
  });

  it("throws when Linear answers success but sends no issue", async () => {
    stubLinear(found, { data: { issueUpdate: { success: true, issue: null } } });
    await expect(createLinear("lin_api_test").setStatus("WT-7", "Todo")).rejects.toThrow("Linear did not move WT-7 to Todo.");
  });

  it("throws when the team of the issue has no state with the name", async () => {
    stubLinear({ data: { issue: { id: "uuid-wt-7", team: { key: "WT", states: { nodes: [] } } } } });
    await expect(createLinear("lin_api_test").setStatus("WT-7", "Todo")).rejects.toThrow('Linear team WT has no status "Todo".');
  });

  it("throws when Linear sends no issue", async () => {
    stubLinear({ data: { issue: null } });
    await expect(createLinear("lin_api_test").setStatus("WT-7", "Todo")).rejects.toThrow("Linear sent no issue WT-7.");
  });

  it("stops the request when the timeout passes", async () => {
    stubStalled();
    await expect(createLinear("lin_api_test", { timeout: 10 }).setStatus("WT-7", "Todo")).rejects.toThrow(
      /Linear could not get WT-7: .*(timeout|timed out)/i,
    );
  });

  it("stops the update when the timeout passes", async () => {
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) =>
        n++ === 0
          ? Promise.resolve(new Response(JSON.stringify(found), { headers: { "Content-Type": "application/json" } }))
          : new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))),
      ),
    );
    await expect(createLinear("lin_api_test", { timeout: 10 }).setStatus("WT-7", "Todo")).rejects.toThrow(
      /Linear could not move WT-7 to Todo: .*(timeout|timed out)/i,
    );
  });
});

describe("comment", () => {
  const found = { data: { issue: { id: "uuid-wt-7" } } };

  it("adds the comment to the issue", async () => {
    const requests = stubLinear(found, { data: { commentCreate: { success: true } } });
    await createLinear("lin_api_test").comment("WT-7", "Done.");
    expect(requests).toHaveLength(2);
    expect(requests[0]!.variables).toEqual({ key: "WT-7" });
    expect(requests[1]!.query).toContain("commentCreate(input: $input)");
    expect(requests[1]!.variables).toEqual({ input: { issueId: "uuid-wt-7", body: "Done." } });
  });

  it("throws when Linear does not add the comment", async () => {
    stubLinear(found, { data: { commentCreate: { success: false } } });
    await expect(createLinear("lin_api_test").comment("WT-7", "Done.")).rejects.toThrow("Linear did not add the comment to WT-7.");
  });

  it("throws when Linear sends no issue", async () => {
    stubLinear({ data: { issue: null } });
    await expect(createLinear("lin_api_test").comment("WT-7", "Done.")).rejects.toThrow("Linear sent no issue WT-7.");
  });

  it("stops the request when the timeout passes", async () => {
    stubStalled();
    await expect(createLinear("lin_api_test", { timeout: 10 }).comment("WT-7", "Done.")).rejects.toThrow(
      /Linear could not get WT-7: .*(timeout|timed out)/i,
    );
  });

  it("stops the comment when the timeout passes", async () => {
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) =>
        n++ === 0
          ? Promise.resolve(new Response(JSON.stringify(found), { headers: { "Content-Type": "application/json" } }))
          : new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))),
      ),
    );
    const err = await createLinear("lin_api_test", { timeout: 10 })
      .comment("WT-7", "Done.")
      .catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(LinearLastingError);
    expect((err as Error).message).toMatch(/Linear could not add the comment to WT-7: .*(timeout|timed out)/i);
    expect((err as Error).message).toContain(
      "Linear may have added the comment: read the comments of WT-7 before you add it again.",
    );
  });

  it("gives a lasting error of the comment as it is", async () => {
    stubLinear(found, { errors: [{ message: "Bad body", extensions: { type: "invalid input" } }] });
    const err = await createLinear("lin_api_test")
      .comment("WT-7", "Done.")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinearLastingError);
    expect((err as Error).message).toContain("Linear could not add the comment to WT-7");
    expect((err as Error).message).not.toContain("Linear may have added the comment");
  });
});

describe("getIssue", () => {
  const at = "2026-10-01T00:00:00.000Z";
  function stubIssue(over: Record<string, unknown>) {
    const issue = {
      identifier: "WT-7",
      title: "Ship it",
      description: null,
      branchName: "b",
      updatedAt: at,
      archivedAt: null,
      trashed: null,
      completedAt: null,
      canceledAt: null,
      state: { name: "Todo" },
      team: { key: "WT" },
      ...over,
    };
    return stubFetch({ data: { issue } });
  }

  it("gets the issue, its state and its team in one request", async () => {
    const requests = stubIssue({});
    await createLinear("lin_api_test").getIssue("WT-7");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body.variables).toEqual({ key: "WT-7" });
  });

  it("throws when Linear sends no issue", async () => {
    stubFetch({ data: { issue: null } });
    await expect(createLinear("lin_api_test").getIssue("WT-7")).rejects.toThrow("Linear sent no issue WT-7.");
  });

  // Linear answers an issue that it does not have, for example one purged from the trash, with a GraphQL error of the
  // type "invalid input", and a token that cannot read the issue with a 403. A retry does not fix them (WT-702).
  it.each([
    [
      "an issue that Linear does not have",
      400,
      {
        data: null,
        errors: [
          {
            message: "Entity not found: Issue",
            path: ["issue"],
            extensions: { type: "invalid input", code: "INPUT_ERROR", userPresentableMessage: "Could not find referenced Issue." },
          },
        ],
      },
      "Linear could not get WT-7: Entity not found: Issue - Could not find referenced Issue.",
    ],
    ["a 403", 403, {}, "Linear could not get WT-7: GraphQL Error (Code: 403)"],
  ])("throws a lasting error for %s", async (_name, status, body, text) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })),
    );
    const err = await createLinear("lin_api_test").getIssue("WT-7").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinearLastingError);
    expect(err).toHaveProperty("message", text);
  });

  // A bad token or a usage limit is a fault of the whole workspace, not of the issue. It is lasting, and a resume
  // waits for it (WT-702).
  it.each([
    ["a 401 without a body", 401, {}, true],
    [
      "a token that Linear does not know",
      401,
      { errors: [{ message: "Authentication required, not authenticated", extensions: { type: "authentication error" } }] },
      true,
    ],
    [
      "an authentication error with no 401",
      200,
      { errors: [{ message: "Authentication required", extensions: { type: "authentication error" } }] },
      true,
    ],
    ["a usage limit", 200, { errors: [{ message: "Usage limit exceeded", extensions: { type: "usage limit exceeded" } }] }, true],
    ["a 403", 403, {}, false],
    [
      "an issue that Linear does not have",
      400,
      { data: null, errors: [{ message: "Entity not found: Issue", extensions: { type: "invalid input" } }] },
      false,
    ],
  ])("gives a workspace error only for a bad token or a usage limit: %s", async (_name, status, body, workspace) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })),
    );
    const err = await createLinear("lin_api_test").getIssue("WT-7").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinearLastingError);
    expect(err instanceof LinearWorkspaceError).toBe(workspace);
  });

  it("throws an error that is not lasting for a 5xx", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Bad Gateway", { status: 502, headers: { "Content-Type": "text/plain" } })),
    );
    const err = await createLinear("lin_api_test").getIssue("WT-7").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(LinearLastingError);
    expect(err).toHaveProperty("message", expect.stringContaining("Linear could not get WT-7: "));
  });

  it("stops the request when the timeout passes", async () => {
    stubStalled();
    await expect(createLinear("lin_api_test", { timeout: 10 }).getIssue("WT-7")).rejects.toThrow(
      /Linear could not get WT-7: .*(timeout|timed out)/i,
    );
  });

  it.each([
    ["an issue that is not archived", { archivedAt: null, trashed: null }, false],
    ["an archived issue", { archivedAt: "2026-10-08T00:00:00.000Z", trashed: null }, true],
    ["a trashed issue", { archivedAt: null, trashed: true }, true],
  ])("getIssue marks an archived or trashed issue as archived: %s", async (_name, over, archived) => {
    stubIssue(over);
    expect(await createLinear("lin_api_test").getIssue("WT-7")).toEqual({
      key: "WT-7",
      title: "Ship it",
      description: "",
      status: "Todo",
      team: "WT",
      branch: "b",
      updatedAt: at,
      archived,
      closedAt: null,
    });
  });

  it.each([
    ["a done issue", { completedAt: "2026-10-08T00:00:00.000Z", canceledAt: null }, "2026-10-08T00:00:00.000Z"],
    ["a canceled issue", { completedAt: null, canceledAt: "2026-10-09T00:00:00.000Z" }, "2026-10-09T00:00:00.000Z"],
    ["an open issue", { completedAt: null, canceledAt: null }, null],
  ])("getIssue gives the close time of %s", async (_name, over, closedAt) => {
    stubIssue(over);
    expect((await createLinear("lin_api_test").getIssue("WT-7")).closedAt).toBe(closedAt);
  });
});

describe("children", () => {
  it("gets the sub-issues of the issue in one request", async () => {
    const child = {
      identifier: "WT-6",
      title: "Store it",
      description: null,
      updatedAt: "2026-10-07T00:00:00Z",
      archivedAt: null,
      trashed: null,
      completedAt: null,
      canceledAt: null,
      branchName: "greg/wt-6-store-it",
      state: { name: "Scoping" },
      team: { key: "WT" },
    };
    const requests = stubFetch({ data: { issue: { children: { nodes: [child], pageInfo: { hasNextPage: false } } } } });
    const linear = createLinear("lin_api_test");

    expect(await linear.children("WT-5")).toEqual([
      {
        key: "WT-6",
        title: "Store it",
        description: "",
        status: "Scoping",
        team: "WT",
        branch: "greg/wt-6-store-it",
        updatedAt: "2026-10-07T00:00:00.000Z",
        archived: false,
        closedAt: null,
      },
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body.variables).toEqual({ key: "WT-5" });
  });

  it("throws when the issue has more sub-issues than one page", async () => {
    stubFetch({ data: { issue: { children: { nodes: [], pageInfo: { hasNextPage: true } } } } });
    await expect(createLinear("lin_api_test").children("WT-5")).rejects.toThrow("WT-5 has more than 250 sub-issues");
  });

  it.each([
    ["an archived", { archivedAt: "2026-10-08T00:00:00Z", trashed: null }],
    // Linear archives a deleted issue, but the check of trashed does not need archivedAt.
    ["a trashed", { archivedAt: null, trashed: true }],
  ])("marks %s sub-issue as archived", async (_name, over) => {
    const child = { identifier: "WT-6", title: "Store it", description: "", updatedAt: "2026-10-07T00:00:00Z", branchName: "b", state: null, team: null, ...over };
    stubFetch({ data: { issue: { children: { nodes: [child], pageInfo: { hasNextPage: false } } } } });
    expect((await createLinear("lin_api_test").children("WT-5"))[0]!.archived).toBe(true);
  });

  it("throws when Linear has no issue with the key", async () => {
    stubFetch({ data: { issue: null } });
    await expect(createLinear("lin_api_test").children("WT-5")).rejects.toThrow("Linear sent no issue WT-5.");
  });
});

// A body for stubRoutes: the request gets no answer until its signal aborts.
const STALL = Symbol("stall");

// A stand-in for Linear and the upload store. A GraphQL request gets the next body; a PUT gets the status.
function stubRoutes(bodies: unknown[], putStatus = 200) {
  const graphql: { query: string; variables: Record<string, unknown> }[] = [];
  const puts: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === "PUT") {
        puts.push({ url, init });
        return new Response(null, { status: putStatus });
      }
      graphql.push(JSON.parse(init.body as string));
      const body = bodies[graphql.length - 1];
      if (body === STALL) {
        return new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
      }
      return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    }),
  );
  return { graphql, puts };
}

describe("uploadAttachment", () => {
  const prepared = {
    data: {
      fileUpload: {
        success: true,
        uploadFile: {
          uploadUrl: "https://storage.example/put?sig=1",
          assetUrl: "https://uploads.linear.app/a/shot.png",
          headers: [{ key: "x-goog-meta-Key", value: "v1" }],
        },
      },
    },
  };
  const input = { issue: "WT-5", filename: "shot.png", contentType: "image/png", data: new Uint8Array([1, 2, 3]), title: "shot" };

  it("prepares the upload, PUTs the bytes with the signed headers and attaches the asset URL to the issue", async () => {
    const { graphql, puts } = stubRoutes([prepared, { data: { attachmentCreate: { success: true } } }]);
    expect(await createLinear("lin_api_test").uploadAttachment(input)).toBe("https://uploads.linear.app/a/shot.png");
    expect(graphql[0]!.variables).toEqual({ contentType: "image/png", filename: "shot.png", size: 3 });
    expect(puts).toHaveLength(1);
    expect(puts[0]!.url).toBe("https://storage.example/put?sig=1");
    const headers = new Headers(puts[0]!.init.headers);
    expect(headers.get("x-goog-meta-key")).toBe("v1");
    expect(headers.get("content-type")).toBe("image/png");
    expect(graphql[1]!.variables).toEqual({
      input: { issueId: "WT-5", url: "https://uploads.linear.app/a/shot.png", title: "shot" },
    });
  });

  it("throws and attaches nothing when the PUT fails", async () => {
    const { graphql } = stubRoutes([prepared], 403);
    await expect(createLinear("lin_api_test").uploadAttachment(input)).rejects.toThrow(
      "Linear could not store shot.png: HTTP 403.",
    );
    expect(graphql).toHaveLength(1);
  });

  it("says that Linear may have attached the file when the attach times out", async () => {
    stubRoutes([prepared, STALL]);
    const err = await createLinear("lin_api_test", { timeout: 10 })
      .uploadAttachment(input)
      .catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(LinearLastingError);
    expect((err as Error).message).toMatch(/Linear could not attach shot.png to WT-5: .*(timeout|timed out)/i);
    expect((err as Error).message).toContain(
      "Linear may have attached shot.png: read the attachments of WT-5 before you attach it again.",
    );
  });

  it("gives a lasting error of the attach as it is", async () => {
    stubRoutes([prepared, { errors: [{ message: "Bad URL", extensions: { type: "invalid input" } }] }]);
    const err = await createLinear("lin_api_test")
      .uploadAttachment(input)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinearLastingError);
    expect((err as Error).message).not.toContain("Linear may have attached");
  });
});

describe("saveDocument", () => {
  const issueId = { data: { issue: { id: "issue-uuid" } } };
  const saved = (op: string) => ({ data: { [op]: { success: true, document: { id: "doc1", url: "https://linear.app/d/doc1" } } } });

  it("creates a document on the issue", async () => {
    const { graphql } = stubRoutes([issueId, saved("documentCreate")]);
    const res = await createLinear("lin_api_test").saveDocument({ issue: "WT-5", title: "WT-5 proof", content: "# Proof" });
    expect(res).toEqual({ id: "doc1", url: "https://linear.app/d/doc1", title: "WT-5 proof" });
    expect(graphql[0]!.variables).toEqual({ key: "WT-5" });
    expect(graphql[1]!.variables).toEqual({ input: { title: "WT-5 proof", content: "# Proof", issueId: "issue-uuid" } });
  });

  it("says that Linear may have created the document when the create times out", async () => {
    stubRoutes([issueId, STALL]);
    const err = await createLinear("lin_api_test", { timeout: 10 })
      .saveDocument({ issue: "WT-5", title: "WT-5 proof", content: "# Proof" })
      .catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(LinearLastingError);
    expect((err as Error).message).toMatch(/Linear could not create the document "WT-5 proof" on WT-5: .*(timeout|timed out)/i);
    expect((err as Error).message).toContain(
      "Linear may have created the document: read the documents of WT-5, and give the id of the document to change it.",
    );
  });

  it("gives a lasting error of the create as it is", async () => {
    stubRoutes([issueId, { errors: [{ message: "Bad title", extensions: { type: "invalid input" } }] }]);
    const err = await createLinear("lin_api_test")
      .saveDocument({ issue: "WT-5", title: "T", content: "C" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinearLastingError);
    expect((err as Error).message).not.toContain("Linear may have created");
  });

  it("updates a document of the issue by id", async () => {
    const doc = { data: { document: { id: "doc1", issue: { id: "issue-uuid" } } } };
    const { graphql } = stubRoutes([issueId, doc, saved("documentUpdate")]);
    const res = await createLinear("lin_api_test").saveDocument({ issue: "WT-5", title: "T", content: "C", id: "doc1" });
    expect(res.id).toBe("doc1");
    expect(graphql[2]!.variables).toEqual({ id: "doc1", input: { title: "T", content: "C" } });
  });

  it("returns the id that Linear gives for a document that the agent names by its slug", async () => {
    const doc = { data: { document: { id: "doc1", issue: { id: "issue-uuid" } } } };
    const { graphql } = stubRoutes([issueId, doc, saved("documentUpdate")]);
    const res = await createLinear("lin_api_test").saveDocument({ issue: "WT-5", title: "T", content: "C", id: "t-0a1b2c" });
    expect(res).toEqual({ id: "doc1", url: "https://linear.app/d/doc1", title: "T" });
    expect(graphql[2]!.variables).toEqual({ id: "t-0a1b2c", input: { title: "T", content: "C" } });
  });

  it("appends the section to the stored content byte for byte, and keeps the stored title (WT-1022)", async () => {
    const stored = "# WT-5 proof\n\n## Walkthrough\n\n![shot](https://uploads.linear.app/x/y)\n";
    const doc = { data: { document: { id: "doc1", title: "WT-5 proof", content: stored, issue: { id: "issue-uuid" } } } };
    const { graphql } = stubRoutes([issueId, doc, saved("documentUpdate")]);
    const res = await createLinear("lin_api_test").saveDocument({ issue: "WT-5", content: "## Output after abc1234", id: "doc1", append: true });
    expect(res).toEqual({ id: "doc1", url: "https://linear.app/d/doc1", title: "WT-5 proof" });
    const input = (graphql[2]!.variables as { input: { title: string; content: string } }).input;
    expect(input.content.startsWith(stored)).toBe(true);
    expect(input.content.endsWith("## Output after abc1234")).toBe(true);
    expect(input).toEqual({ title: "WT-5 proof", content: `${stored}\n\n## Output after abc1234` });
  });

  it.each([
    ["as the runner wrote it", "\n\n## Output after abc1234"],
    ["with a new line at the end", "\n\n## Output after abc1234\n"],
  ])("sends no update and returns the document when the stored content already ends with the section %s (WT-1022)", async (_case, tail) => {
    const stored = `# WT-5 proof\n\n## Walkthrough${tail}`;
    const doc = { data: { document: { id: "doc1", title: "WT-5 proof", url: "https://linear.app/d/doc1", content: stored, issue: { id: "issue-uuid" } } } };
    const { graphql } = stubRoutes([issueId, doc]);
    const res = await createLinear("lin_api_test").saveDocument({ issue: "WT-5", content: "## Output after abc1234", id: "doc1", append: true });
    expect(res).toEqual({ id: "doc1", url: "https://linear.app/d/doc1", title: "WT-5 proof" });
    expect(graphql).toHaveLength(2);
  });

  it("says that Linear may have added the section when the update of an append times out (WT-1022)", async () => {
    const doc = { data: { document: { id: "doc1", title: "WT-5 proof", url: "https://linear.app/d/doc1", content: "# WT-5 proof", issue: { id: "issue-uuid" } } } };
    stubRoutes([issueId, doc, STALL]);
    const err = await createLinear("lin_api_test", { timeout: 10 })
      .saveDocument({ issue: "WT-5", content: "## Output after abc1234", id: "doc1", append: true })
      .catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(LinearLastingError);
    expect((err as Error).message).toContain("Linear may have added the section: send the same append again, and the runner adds it only once.");
  });

  it.each([
    ["no document", { data: { document: null } }, "Linear has no document doc1."],
    ["no content", { data: { document: { id: "doc1", title: "WT-5 proof", content: null, issue: { id: "issue-uuid" } } } }, "Linear sent no content of the document doc1"],
    ["an empty content", { data: { document: { id: "doc1", title: "WT-5 proof", content: "", issue: { id: "issue-uuid" } } } }, "Linear sent no content of the document doc1"],
  ])("throws and sends no update when the read of the stored content gives %s (WT-1022)", async (_case, doc, error) => {
    const { graphql } = stubRoutes([issueId, doc]);
    await expect(createLinear("lin_api_test").saveDocument({ issue: "WT-5", content: "## Output after abc1234", id: "doc1", append: true })).rejects.toThrow(error);
    expect(graphql).toHaveLength(2);
  });

  it("refuses to update a document of another issue", async () => {
    const doc = { data: { document: { id: "doc9", issue: { id: "other-uuid" } } } };
    const { graphql } = stubRoutes([issueId, doc]);
    await expect(
      createLinear("lin_api_test").saveDocument({ issue: "WT-5", title: "T", content: "C", id: "doc9" }),
    ).rejects.toThrow("The document doc9 is not a document of WT-5.");
    expect(graphql).toHaveLength(2);
  });

  it("refuses to update a document of a project, which has no issue", async () => {
    const doc = { data: { document: { id: "doc8", issue: null } } };
    const { graphql } = stubRoutes([issueId, doc]);
    await expect(
      createLinear("lin_api_test").saveDocument({ issue: "WT-5", title: "T", content: "C", id: "doc8" }),
    ).rejects.toThrow("The document doc8 is not a document of WT-5.");
    expect(graphql).toHaveLength(2);
  });

  it("refuses to update an unknown document with the error of Linear", async () => {
    // Linear answers an unknown id with a GraphQL error.
    const notFound = {
      data: null,
      errors: [
        {
          message: "Entity not found: Document",
          path: ["document"],
          extensions: { type: "invalid input", code: "INVALID_INPUT", userPresentableMessage: "Could not find referenced Document." },
        },
      ],
    };
    const { graphql } = stubRoutes([issueId, notFound]);
    await expect(
      createLinear("lin_api_test").saveDocument({ issue: "WT-5", title: "T", content: "C", id: "nope" }),
    ).rejects.toThrow(/could not get the document nope: .*Entity not found: Document/);
    expect(graphql).toHaveLength(2);
  });

  // Defensive: Linear answers an unknown id with an error, as above, and not with a null document.
  it("refuses to update a document that Linear sends as null", async () => {
    const { graphql } = stubRoutes([issueId, { data: { document: null } }]);
    await expect(
      createLinear("lin_api_test").saveDocument({ issue: "WT-5", title: "T", content: "C", id: "nope" }),
    ).rejects.toThrow("Linear has no document nope.");
    expect(graphql).toHaveLength(2);
  });
});

describe("comments", () => {
  const at = "2026-10-23T10:00:00.000Z";
  const comments = (bodies: string[], pageInfo = { hasNextPage: false, endCursor: null as string | null }) => ({
    data: { issue: { comments: { nodes: bodies.map((body) => ({ body, createdAt: at, id: "c" })), pageInfo } } },
  });

  it("reads the body and the createdAt of each comment of the issue, of every page", async () => {
    const { graphql } = stubRoutes([comments(["LGTM"], { hasNextPage: true, endCursor: "c2" }), comments(["Live in release-3 (`aaaaaaa`): x. PRs: #9"])]);
    expect(await createLinear("lin_api_test").comments("WT-5")).toEqual([
      { body: "LGTM", createdAt: at },
      { body: "Live in release-3 (`aaaaaaa`): x. PRs: #9", createdAt: at },
    ]);
    expect(graphql[0]!.query).toContain("nodes { body createdAt }");
    expect(graphql.map((g) => g.variables)).toEqual([
      { key: "WT-5", after: null },
      { key: "WT-5", after: "c2" },
    ]);
  });

  it("throws when Linear sends no issue", async () => {
    stubRoutes([{ data: { issue: null } }]);
    await expect(createLinear("lin_api_test").comments("WT-5")).rejects.toThrow("Linear sent no issue WT-5.");
  });

  it("throws when Linear sends a next page with no cursor", async () => {
    stubRoutes([comments(["LGTM"], { hasNextPage: true, endCursor: null })]);
    await expect(createLinear("lin_api_test").comments("WT-5")).rejects.toThrow(
      "Linear sent a next page of the comments of WT-5 with no cursor.",
    );
  });
});

describe("readTeam", () => {
  function stubTeam(status: number, body: unknown) {
    const requests: { query: string; variables: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        requests.push(JSON.parse(init.body as string));
        return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
      }),
    );
    return requests;
  }

  it("gives true when Linear has the team with the key", async () => {
    const requests = stubTeam(200, { data: { teams: { nodes: [{ id: "t1" }] } } });
    expect(await createLinear("lin_api_test").readTeam("NS")).toBe(true);
    expect(requests[0]?.variables).toEqual({ team: { key: { eq: "NS" } } });
  });

  // Linear gives the same answer for a team that does not exist and for a team that a team-scoped key cannot read.
  it.each([
    ["no team with the key", 200, { data: { teams: { nodes: [] } } }],
    ["Entity not found", 400, { data: null, errors: [{ message: "Entity not found: Team", extensions: { type: "invalid input", code: "INPUT_ERROR" } }] }],
    // The answer of real Linear. The SDK puts userPresentableMessage in the message of its GraphQL error.
    [
      "Entity not found with a userPresentableMessage",
      400,
      {
        data: null,
        errors: [
          {
            message: "Entity not found: Team",
            path: ["teams"],
            extensions: { type: "invalid input", code: "INPUT_ERROR", userPresentableMessage: "Could not find referenced Team." },
          },
        ],
      },
    ],
  ])("gives false for %s", async (_name, status, body) => {
    stubTeam(status, body);
    expect(await createLinear("lin_api_test").readTeam("NS")).toBe(false);
  });

  it("throws LinearWorkspaceError for a refused token", async () => {
    stubTeam(401, { errors: [{ message: "Authentication required, not authenticated", extensions: { type: "authentication error" } }] });
    await expect(createLinear("lin_api_test").readTeam("NS")).rejects.toBeInstanceOf(LinearWorkspaceError);
  });

  // Linear refuses the token for the team: the check reports problem token (WT-1073).
  it.each([
    ["a 403", 403, {}],
    ["a forbidden GraphQL error", 200, { errors: [{ message: "Forbidden", extensions: { type: "forbidden" } }] }],
  ])("throws LinearWorkspaceError for %s", async (_name, status, body) => {
    stubTeam(status, body);
    const err = await createLinear("lin_api_test").readTeam("NS").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinearWorkspaceError);
    expect((err as Error).message).toMatch(/^Linear could not read the team NS: /);
  });

  // Only "Entity not found" gives false: another input error of Linear is lasting, and the check reports no answer.
  it("throws LinearLastingError, not false, for an input error other than Entity not found", async () => {
    stubTeam(400, {
      data: null,
      errors: [
        {
          message: "Argument Validation Error",
          extensions: { type: "invalid input", code: "INPUT_ERROR", userPresentableMessage: "The key of the team is not valid." },
        },
      ],
    });
    const err = await createLinear("lin_api_test").readTeam("NS").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinearLastingError);
    expect(err).not.toBeInstanceOf(LinearWorkspaceError);
  });

  it("throws an error that is not lasting for a 5xx", async () => {
    stubTeam(503, {});
    const err = await createLinear("lin_api_test").readTeam("NS").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(LinearLastingError);
  });
});
