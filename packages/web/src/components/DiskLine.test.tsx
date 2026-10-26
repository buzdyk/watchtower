import { act, screen } from "@testing-library/react";
import type { DiskReport, DiskState } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeClient, renderApp } from "../test/render.tsx";
import { REFRESH_MS } from "../usePolling.ts";

afterEach(() => {
  vi.useRealTimers();
});

const GIB = 1024 ** 3;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const report = (over: Partial<DiskReport> = {}): DiskReport => ({
  minFree: 5 * GIB,
  disks: [
    { path: "/var/lib/docker", free: 40 * GIB, size: 100 * GIB, error: null },
    { path: "/", free: 30.25 * GIB, size: 100 * GIB, error: null },
  ],
  held: false,
  reportedAt: ago(2 * 60_000),
  ...over,
});
// The checkout line has no report and its own status, so the disk line is the paragraph with "disk" in it.
const line = async () => (await screen.findByText(/Disk space|disk/)).closest("p")!;
const status = async () => (await line()).querySelector("[role=status]")!;
const render = (disk: () => Promise<DiskState>) => renderApp(fakeClient({ disk }));
const down = async (): Promise<never> => {
  throw new Error("down");
};

describe("the disks of the runner on the Dashboard", () => {
  it("shows the free space of each disk and the time of the check", async () => {
    render(async () => ({ report: report() }));
    const p = await line();
    expect(p).toHaveTextContent("Disk space: 40.0 of 100.0 GiB free on /var/lib/docker, 30.3 of 100.0 GiB free on /. Checked 2 minutes ago.");
    expect(await status()).toHaveTextContent(/^Disk space: 40\.0 of 100\.0 GiB free on \/var\/lib\/docker, 30\.3 of 100\.0 GiB free on \/\.$/);
    expect(p).not.toHaveClass("checkout-warn");
  });

  it("warns that no run starts, and names the disk below the limit", async () => {
    const disks = [
      { path: "/var/lib/docker", free: 1.5 * GIB, size: 100 * GIB, error: null },
      { path: "/", free: 30 * GIB, size: 100 * GIB, error: null },
    ];
    render(async () => ({ report: report({ disks, held: true }) }));
    expect(await status()).toHaveTextContent(
      /^Disk space: 1\.5 of 100\.0 GiB free on \/var\/lib\/docker, 30\.0 of 100\.0 GiB free on \/\. No run starts: \/var\/lib\/docker has less than 5\.0 GiB free\.$/,
    );
    expect(await line()).toHaveClass("checkout-warn");
  });

  it("names each disk below the limit", async () => {
    const disks = [
      { path: "/var/lib/docker", free: GIB, size: 100 * GIB, error: null },
      { path: "/", free: 2 * GIB, size: 100 * GIB, error: null },
    ];
    render(async () => ({ report: report({ disks, held: true }) }));
    expect(await status()).toHaveTextContent("No run starts: /var/lib/docker and / have less than 5.0 GiB free.");
  });

  it("warns with the error of a disk that the runner could not read, and does not say that no run starts", async () => {
    const disks = [
      { path: "/var/lib/docker", free: null, size: null, error: "EACCES: permission denied" },
      { path: "/", free: 30 * GIB, size: 100 * GIB, error: null },
    ];
    render(async () => ({ report: report({ disks }) }));
    expect(await status()).toHaveTextContent(
      /^Disk space: the runner could not read \/var\/lib\/docker \(EACCES: permission denied\), 30\.0 of 100\.0 GiB free on \/\.$/,
    );
    expect(await line()).toHaveClass("checkout-warn");
  });

  it("says that no report came before the first report", async () => {
    render(async () => ({ report: null }));
    expect(await screen.findByText("No disk report from the runner.")).toBeInTheDocument();
  });

  it("says that no report came when the last one is 5 minutes old, with its time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-26T12:00:00.000Z"));
    render(async () => ({ report: report({ reportedAt: "2026-10-26T11:55:00.000Z" }) }));
    const p = (await screen.findByText("No disk report from the runner.")).closest("p")!;
    expect(p).toHaveTextContent("No disk report from the runner. Last report: 5 minutes ago.");
    expect(p).not.toHaveTextContent("GiB");
  });

  it("does not blame the runner when the api fails until the report is old", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<DiskState> = async () => ({ report: report() });
    render(() => load());
    expect(await line()).toHaveTextContent("40.0 of 100.0 GiB free");
    load = down;
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
    const p = (await screen.findByText("Could not refresh the free space of the disks.")).closest("p")!;
    expect(p).toHaveTextContent("Last report: 7 minutes ago.");
    expect(screen.queryByText(/No disk report/)).not.toBeInTheDocument();
  });

  it("keeps the last report when a refresh fails, and alerts when the first load fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<DiskState> = async () => ({ report: report() });
    const { unmount } = render(() => load());
    expect(await line()).toHaveTextContent("40.0 of 100.0 GiB free");
    load = down;
    await act(() => vi.advanceTimersByTimeAsync(REFRESH_MS));
    expect(await line()).toHaveTextContent("40.0 of 100.0 GiB free");
    unmount();

    render(down);
    expect(await screen.findByText("Could not load the free space of the disks.")).toHaveAttribute("role", "alert");
  });
});
