import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { question } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

const menuButton = () => screen.getByRole("button", { name: "Menu" });
const popup = () => screen.queryByRole("navigation", { name: "Menu" });

describe("layout", () => {
  it("shows the app name and the nav links in the side menu", () => {
    renderApp(fakeClient());
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(screen.getAllByText("Watch Tower").length).toBeGreaterThan(0);
    expect(within(side).getAllByRole("link").map((l) => l.textContent)).toEqual(["Inbox", "Runs"]);
  });

  it("marks the active link", () => {
    renderApp(fakeClient(), "/runs");
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(within(side).getByRole("link", { name: "Runs" })).toHaveAttribute("aria-current", "page");
    expect(within(side).getByRole("link", { name: /inbox/i })).not.toHaveAttribute("aria-current");
  });

  it("shows the open question count on the inbox link", async () => {
    renderApp(fakeClient({ open: async () => [question(), question({ id: "q2" })] }));
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Inbox\s*2\s*open$/ })).toBeInTheDocument();
  });
});

describe("old pages", () => {
  for (const path of ["/decisions", "/agents"]) {
    it(`sends ${path} to the runs page`, async () => {
      renderApp(fakeClient(), path);
      expect(await screen.findByRole("heading", { level: 1, name: "Runs" })).toBeInTheDocument();
    });
  }
});

describe("mobile menu", () => {
  it("opens the popup, moves focus into it and closes on Escape", async () => {
    const user = userEvent.setup();
    renderApp(fakeClient());
    expect(menuButton()).toHaveAttribute("aria-expanded", "false");
    expect(popup()).not.toBeInTheDocument();

    await user.click(menuButton());
    expect(menuButton()).toHaveAttribute("aria-expanded", "true");
    const nav = popup();
    expect(nav).toBeInTheDocument();
    expect(menuButton().getAttribute("aria-controls")).toBe(nav?.parentElement?.id);
    expect(within(nav!).getByRole("link", { name: /inbox/i })).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(popup()).not.toBeInTheDocument();
    expect(menuButton()).toHaveAttribute("aria-expanded", "false");
    expect(menuButton()).toHaveFocus();
  });

  it("closes on link click, navigates and marks the new link", async () => {
    const user = userEvent.setup();
    renderApp(fakeClient());
    await user.click(menuButton());
    await user.click(within(popup()!).getByRole("link", { name: "Runs" }));

    expect(popup()).not.toBeInTheDocument();
    expect(menuButton()).toHaveFocus();
    expect(screen.getByRole("heading", { level: 1, name: "Runs" })).toBeInTheDocument();
    await user.click(menuButton());
    expect(within(popup()!).getByRole("link", { name: "Runs" })).toHaveAttribute("aria-current", "page");
  });

  it("closes on a click outside the popup", async () => {
    const user = userEvent.setup();
    renderApp(fakeClient());
    await user.click(menuButton());
    await user.click(screen.getByRole("heading", { level: 1 }));
    expect(popup()).not.toBeInTheDocument();
  });
});
