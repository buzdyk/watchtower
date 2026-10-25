import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import type { Session } from "@watchtower/contract";
import { session } from "../test/fixtures.ts";
import { Agent } from "./Agent.tsx";

const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

function card(s: Session) {
  render(
    <MemoryRouter>
      <Agent session={s} />
    </MemoryRouter>,
  );
  return screen.getByRole("article");
}

describe("session card", () => {
  it("shows a healthy icon for a running session with a recent heartbeat", () => {
    card(session({ status: "running", lastHeartbeatAt: secondsAgo(40) }));
    const icon = screen.getByRole("img", { name: "Healthy, last heartbeat 40 seconds ago" });
    expect(icon).toHaveClass("heartbeat-healthy");
    expect(icon.getAttribute("title")).toMatch(/^Healthy, last heartbeat 40 seconds ago \(.+\)$/);
  });

  it("shows a healthy icon at the limit of 2 min", () => {
    card(session({ status: "running", lastHeartbeatAt: secondsAgo(119) }));
    expect(screen.getByRole("img", { name: /^Healthy, last heartbeat 2 minutes ago$/ })).toBeInTheDocument();
  });

  it("shows an unhealthy icon for a running session with an old heartbeat", () => {
    card(session({ status: "running", lastHeartbeatAt: secondsAgo(3 * 60) }));
    const icon = screen.getByRole("img", { name: "Unhealthy, last heartbeat 3 minutes ago" });
    expect(icon).toHaveClass("heartbeat-unhealthy");
    expect(icon.getAttribute("title")).toMatch(/^Unhealthy, last heartbeat 3 minutes ago \(.+\)$/);
  });

  it.each(["waiting", "done", "failed"] as const)("shows no icon for a %s session", (status) => {
    const c = card(session({ status, lastHeartbeatAt: secondsAgo(3 * 60) }));
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(c).not.toHaveTextContent(/heartbeat/i);
  });
});
