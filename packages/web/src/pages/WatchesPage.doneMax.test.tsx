import { within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DONE_LIMIT, DONE_MAX, type DoneRow } from "@watchtower/contract";
import { issue } from "../test/fixtures.ts";
import { fakeClient, renderApp, setupUser } from "../test/render.tsx";

// With the real values, the test clicks Show more 19 times and shows 1000 rows, and in a full `pnpm test`, where 2
// packages run at a time, it goes past 30 s. DONE_MAX is not a multiple of DONE_LIMIT, so the last Show more also
// stops at DONE_MAX.
vi.mock("@watchtower/contract", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@watchtower/contract")>()),
  DONE_LIMIT: 2,
  DONE_MAX: 5,
}));

const issueRow = (key: string): DoneRow => {
  const { title, status, prs, closedAt, updatedAt } = issue({ key });
  return { kind: "issue", issue: { key, title, status, prs, closedAt, updatedAt } };
};

describe("done list at DONE_MAX", () => {
  it("says that only the newest rows show at the most that one read gives", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      done: async (params: { limit?: number } = {}) =>
        Array.from({ length: Math.min(params.limit ?? DONE_LIMIT, DONE_MAX + 1) }, (_, n) => issueRow(`WT-${n + 1}`)),
    });
    const v = within(renderApp(client, "/watches/done").container);
    for (let limit = DONE_LIMIT; limit < DONE_MAX; limit += DONE_LIMIT) {
      await user.click(await v.findByRole("button", { name: "Show more" }));
    }
    expect(client.done.list).toHaveBeenLastCalledWith({ limit: DONE_MAX, team: "WT" });
    expect(await v.findAllByRole("article")).toHaveLength(DONE_MAX);
    expect(v.getByText(`The ${DONE_MAX} newest are shown.`)).toBeInTheDocument();
    expect(v.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
  });
});
