import { render, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { ChangesProvider } from "../changes.tsx";
import { ClientProvider } from "../client.tsx";
import { changes, fakeClient, reload } from "../test/render.tsx";
import { DiskHold } from "./DiskHold.tsx";

// The page shows no hold before the watch loads, when it does not load and when it is done: see WatchPage.test.tsx.
const GIB = 1024 ** 3;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const disks = [
  { path: "/var/lib/docker", free: GIB, size: 100 * GIB, error: null },
  { path: "/", free: 2 * GIB, size: 100 * GIB, error: null },
];
const held = (over: { held?: boolean; reportedAt?: string } = {}) => ({
  report: { minFree: 5 * GIB, disks, held: true, reportedAt: ago(60_000), ...over },
});

function show(disk: NonNullable<NonNullable<Parameters<typeof fakeClient>[0]>["disk"]>) {
  const v = within(
    render(
      <ClientProvider client={fakeClient({ disk })}>
        <ChangesProvider source={changes}>
          <MemoryRouter>
            <div role="status">
              <DiskHold team="WT" />
            </div>
          </MemoryRouter>
        </ChangesProvider>
      </ClientProvider>,
    ).container,
  );
  return { v, hold: () => v.queryByText(/Disk space is low/) };
}

describe("DiskHold", () => {
  it("names the low disks and the limit, says that the runs wait, and links to the Ops page of the team", async () => {
    const { v } = show(async () => held());
    const line = (await v.findByText(/Disk space is low/)).closest("p")!;
    expect(line).toHaveTextContent(
      "Disk space is low: /var/lib/docker and / have less than 5.0 GiB free. No run starts or resumes, so a sent message or an answer waits until there is space again. See Ops.",
    );
    expect(line.closest("[role=status]")).not.toBeNull();
    expect(within(line).getByRole("link", { name: "Ops" })).toHaveAttribute("href", "/wt/ops?tab=runners");
  });

  it.each([
    ["the runner does not hold the runs", () => held({ held: false })],
    ["the report is old", () => held({ reportedAt: ago(10 * 60_000) })],
  ])("shows no line when %s", async (_, report) => {
    const disk = vi.fn(async () => report());
    const { hold } = show(disk);
    await waitFor(() => expect(disk).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hold()).toBeNull();
  });

  it("shows no line when the load fails", async () => {
    const disk = vi.fn(async (): Promise<never> => {
      throw new Error("down");
    });
    const { hold } = show(disk);
    await waitFor(() => expect(disk).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hold()).toBeNull();
  });

  it("keeps the line when a load fails after a held report, and removes it when a load clears the hold", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let state: () => ReturnType<typeof held> = () => held();
      const { v, hold } = show(async () => state());
      expect(await v.findByText(/Disk space is low/)).toBeInTheDocument();
      state = () => {
        throw new Error("down");
      };
      await reload();
      expect(hold()).toBeInTheDocument();
      state = () => held({ held: false });
      await reload();
      expect(hold()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
