import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatDate } from "../time.ts";
import { Time } from "./Time.tsx";

// Noon of the local day, so that the dates of the test are the same in each time zone.
const now = new Date(2026, 9, 23, 12).getTime();
const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();

describe("Time", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });
  afterEach(() => vi.useRealTimers());

  it("shows a time relative to now", () => {
    render(<Time at={ago(5 * 60)} />);
    expect(screen.getByText("5 minutes ago").tagName).toBe("TIME");
  });

  it("gives the exact date and time on hover", () => {
    const at = ago(5 * 60);
    render(<Time at={at} />);
    expect(screen.getByText("5 minutes ago")).toHaveAttribute("title", formatDate(at));
    expect(formatDate(at)).toMatch(/Oct 23, 2026, 11:55/);
  });

  // A screen reader reads the title as the description. The dateTime holds the ISO time for a machine.
  it("gives the exact date and time as the accessible description, and the ISO time in dateTime", () => {
    const at = ago(5 * 60);
    render(<Time at={at} />);
    const el = screen.getByText("5 minutes ago");
    expect(el).toHaveAccessibleDescription(formatDate(at));
    expect(el).toHaveAttribute("dateTime", at);
  });

  it("updates the text when a minute passes, with one timer for the page", async () => {
    render(
      <>
        <Time at={ago(5 * 60)} />
        <Time at={ago(3600)} />
      </>,
    );
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(screen.getByText("6 minutes ago")).toBeInTheDocument();
    expect(screen.getByText("1 hour ago")).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(1);
  });

  it("shows the date for a time older than about a week", () => {
    const at = ago(12 * 86_400);
    render(<Time at={at} />);
    expect(screen.queryByText("12 days ago")).toBeNull();
    expect(screen.getByText("Oct 11, 2026")).toHaveAttribute("title", formatDate(at));
  });
});

// A duration (formatMs, formatDuration) is not a time and stays as it is: see the done list of WatchesPage.test.tsx.
