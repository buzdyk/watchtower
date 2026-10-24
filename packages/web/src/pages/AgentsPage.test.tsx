import { act, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { session } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

afterEach(() => {
  vi.useRealTimers();
});

describe("agents", () => {
  it("lists sessions with issue, kind, status, summary and heartbeat", async () => {
    renderApp(
      fakeClient({ sessions: async () => [session(), session({ id: "s2", issue: "WT-7", kind: "review", status: "failed", summary: null })] }),
      "/agents",
    );
    const first = await screen.findByRole("article", { name: "WT-12 scoping" });
    expect(within(first).getByRole("link", { name: "WT-12" })).toHaveAttribute("href", "/issues/WT-12");
    expect(within(first).getByText("running")).toBeInTheDocument();
    expect(within(first).getByText("Reading the API routes")).toBeInTheDocument();
    expect(within(first).getByText("3 minutes ago")).toBeInTheDocument();

    const second = screen.getByRole("article", { name: "WT-7 review" });
    expect(within(second).getByText("failed")).toBeInTheDocument();
    expect(within(second).getByText("No summary yet.")).toBeInTheDocument();
  });

  it("refreshes every 5 seconds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const client = fakeClient({ sessions: async () => [session()] });
    renderApp(client, "/agents");
    await screen.findByRole("article");
    expect(client.sessions.list).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(client.sessions.list).toHaveBeenCalledTimes(2);
  });

  it("shows the empty state", async () => {
    renderApp(fakeClient(), "/agents");
    expect(await screen.findByText("No agent sessions.")).toBeInTheDocument();
  });

  it("shows the error state", async () => {
    renderApp(fakeClient({ sessions: () => Promise.reject(new Error("HTTP 401")) }), "/agents");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load: HTTP 401");
  });
});
