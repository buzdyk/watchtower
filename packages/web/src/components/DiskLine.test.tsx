import { act, screen, within } from "@testing-library/react";
import type { DiskReport, DiskState } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeClient, renderApp, reload } from "../test/render.tsx";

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
// The checkout line has no report and its own status, so the disk line is the paragraph with "disk" in it. The Ops
// page has more text after the runner rows.
const rows = () => within(screen.getByRole("list", { name: "Runners" }));
const line = async () => (await rows().findAllByText(/disk/i))[0]!.closest("p")!;
const status = async () => (await line()).querySelector("[role=status]")!;
// The text of each code element in an element: the paths of the disks.
const code = (el: Element) => [...el.querySelectorAll("code")].map((c) => c.textContent);
const render = (disk: () => Promise<DiskState>) => renderApp(fakeClient({ disk }), "/ops?tab=runners");
const down = async (): Promise<never> => {
  throw new Error("down");
};

describe("the disks of the runner on the Ops page", () => {
  it("shows the free space of each disk and the time of the check", async () => {
    render(async () => ({ report: report() }));
    const p = await line();
    expect(p).toHaveTextContent(
      "Disk space: 40.0 of 100.0 GiB free on /var/lib/docker, 30.3 of 100.0 GiB free on /. No disk is below the limit. Checked 2 minutes ago.",
    );
    expect(await status()).toHaveTextContent(/^No disk is below the limit\.$/);
  });

  it("keeps the status the same when only the free space changes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let free = 40 * GIB;
    render(async () => ({
      report: report({ disks: [{ path: "/var/lib/docker", free, size: 100 * GIB, error: null }] }),
    }));
    expect(await line()).toHaveTextContent("40.0 of 100.0 GiB free");
    const before = (await status()).textContent;
    free = 39 * GIB;
    await reload();
    expect(await line()).toHaveTextContent("39.0 of 100.0 GiB free");
    expect((await status()).textContent).toBe(before);
  });

  it("warns that no run starts, and names the disk below the limit", async () => {
    const disks = [
      { path: "/var/lib/docker", free: 1.5 * GIB, size: 100 * GIB, error: null },
      { path: "/", free: 30 * GIB, size: 100 * GIB, error: null },
    ];
    render(async () => ({ report: report({ disks, held: true }) }));
    expect(await line()).toHaveTextContent("Disk space: 1.5 of 100.0 GiB free on /var/lib/docker, 30.0 of 100.0 GiB free on /.");
    expect(await status()).toHaveTextContent(/^No run starts: \/var\/lib\/docker has less than 5\.0 GiB free\.$/);
    expect(code(await line())).toEqual(["/var/lib/docker", "/", "/var/lib/docker"]);
    expect(code(await status())).toEqual(["/var/lib/docker"]);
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
    expect(await line()).toHaveTextContent("Disk space: 30.0 of 100.0 GiB free on /.");
    expect(await status()).toHaveTextContent(
      /^No disk is below the limit\. The runner could not read \/var\/lib\/docker \(EACCES: permission denied\)\.$/,
    );
    expect(code(await line())).toEqual(["/", "/var/lib/docker"]);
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

  it("shows the disks when the last report is 4 minutes and 59 seconds old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-26T12:00:00.000Z"));
    render(async () => ({ report: report({ reportedAt: "2026-10-26T11:55:01.000Z" }) }));
    expect(await status()).toHaveTextContent(/^No disk is below the limit\.$/);
  });

  it("does not blame the runner for an old report when the api fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<DiskState> = async () => ({ report: report() });
    render(() => load());
    expect(await line()).toHaveTextContent("40.0 of 100.0 GiB free");
    load = down;
    await reload(5 * 60_000);
    const p = (await screen.findByText("Could not refresh the free space of the disks.")).closest("p")!;
    expect(p).toHaveTextContent("Last report: 7 minutes ago.");
    expect(screen.queryByText(/No disk report/)).not.toBeInTheDocument();
  });

  it("shows no line on a second mount before its load ends: a report of the first mount is old by then", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { unmount } = render(async () => ({ report: report({ reportedAt: ago(0) }) }));
    expect(await line()).toHaveTextContent("40.0 of 100.0 GiB free");
    unmount();
    vi.setSystemTime(Date.now() + 6 * 60_000);

    const disk = vi.fn(() => new Promise<DiskState>(() => {}));
    render(disk);
    await vi.waitFor(() => expect(disk).toHaveBeenCalled());
    await act(async () => {});
    expect(rows().queryByText(/disk/i)).not.toBeInTheDocument();
    expect(screen.queryByText("No disk report from the runner.")).not.toBeInTheDocument();
  });

  it("keeps the last report when a refresh fails, and alerts when the first load fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let load: () => Promise<DiskState> = async () => ({ report: report() });
    const { unmount } = render(() => load());
    expect(await line()).toHaveTextContent("40.0 of 100.0 GiB free");
    load = down;
    await reload();
    expect(await line()).toHaveTextContent("40.0 of 100.0 GiB free");
    unmount();

    render(down);
    expect(await screen.findByText("Could not load the free space of the disks.")).toHaveAttribute("role", "alert");
  });
});
