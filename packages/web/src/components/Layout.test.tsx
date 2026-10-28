import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extraction, question, run, sighting } from "../test/fixtures.ts";
import { fakeClient, renderApp, reload } from "../test/render.tsx";

afterEach(() => {
  vi.useRealTimers();
});

const menuButton = () => screen.getByRole("button", { name: "Menu" });
const popup = () => screen.queryByRole("navigation", { name: "Menu" });

describe("layout", () => {
  it("shows the app name and the nav links in the side menu, with Inbox and Watches as titles", () => {
    renderApp(fakeClient());
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(screen.getAllByText("Watch Tower").length).toBeGreaterThan(0);
    expect(within(side).getAllByRole("link").map((l) => l.textContent)).toEqual([
      "Dashboard",
      "Routing",
      "Questions",
      "Extractions",
      "Asks",
      "Scoping",
      "Dev",
      "Handoff",
      "Chats",
      "Done",
      "Events",
    ]);
    expect(within(side).getByText("Inbox").closest("a")).toBeNull();
    const inbox = within(side).getByRole("list", { name: "Inbox" });
    expect(within(inbox).getAllByRole("link").map((l) => l.textContent)).toEqual(["Routing", "Questions", "Extractions", "Asks"]);
    expect(within(side).getByText("Watches").closest("a")).toBeNull();
    const watches = within(side).getByRole("list", { name: "Watches" });
    expect(within(watches).getAllByRole("link").map((l) => l.textContent)).toEqual(["Scoping", "Dev", "Handoff", "Chats"]);
    // Done and Events are for a look back: they go last, apart from the titles.
    const done = within(side).getByRole("link", { name: "Done" });
    expect(done.closest(".nav-minor")).toBe(within(side).getByRole("link", { name: "Events" }).closest(".nav-minor"));
    expect(done.closest(".nav-minor")).not.toBeNull();
    expect(within(side).getByRole("button", { name: "Start a watch" })).toBeInTheDocument();
  });

  for (const [path, name] of [
    ["/", "Dashboard"],
    ["/inbox/routing", "Routing"],
    ["/inbox/questions", "Questions"],
    ["/inbox/extractions", "Extractions"],
    ["/inbox/asks", "Asks"],
    ["/events", "Events"],
    ["/watches", "Scoping"],
    ["/watches/scoping", "Scoping"],
    ["/watches/dev", "Dev"],
    ["/watches/handoff", "Handoff"],
    ["/watches/chats", "Chats"],
    ["/watches/done", "Done"],
  ] as const) {
    it(`marks ${name} as the active link on ${path}`, async () => {
      renderApp(fakeClient(), path);
      const side = screen.getByRole("navigation", { name: "Main" });
      expect(within(side).getAllByRole("link", { current: "page" }).map((l) => l.textContent)).toEqual([name]);
      expect(await screen.findByRole("heading", { level: 1, name })).toBeInTheDocument();
    });
  }

  it("shows the open sighting count on Routing and the open question count on Questions", async () => {
    renderApp(
      fakeClient({
        sightings: async () => [sighting(), sighting({ id: "si2", issue: "WT-31" }), sighting({ id: "si3", issue: "WT-32" })],
        open: async () => [question(), question({ id: "q2" })],
      }),
    );
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Routing\s*3\s*open$/ })).toBeInTheDocument();
    expect(await within(side).findByRole("link", { name: /^Questions\s*2\s*open$/ })).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Events" })).toBeInTheDocument();
  });

  it("shows the unfiled extraction count on Extractions", async () => {
    renderApp(
      fakeClient({
        allExtractions: async () => [extraction(), extraction({ id: "e2" }), extraction({ id: "e3", status: "dropped" })],
      }),
    );
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Extractions\s*2\s*open$/ })).toBeInTheDocument();
  });

  it("sends an old link of the events to the new page", async () => {
    renderApp(fakeClient(), "/inbox/events");
    expect(await screen.findByRole("heading", { level: 1, name: "Events" })).toBeInTheDocument();
  });

  it("shows no count when nothing is open", async () => {
    renderApp(fakeClient());
    const side = screen.getByRole("navigation", { name: "Main" });
    // The dashboard shows "0 open" for each list when the lists have loaded.
    const main = screen.getByRole("main");
    await waitFor(() => expect(within(main).getAllByText("0 open")).toHaveLength(3));
    expect(within(side).getByRole("link", { name: "Routing" })).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Questions" })).toBeInTheDocument();
  });

  it("marks Routing when the open sightings could not load", async () => {
    renderApp(
      fakeClient({
        sightings: async () => {
          throw new Error("down");
        },
      }),
    );
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Routing\s*could not load$/ })).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Questions" })).toBeInTheDocument();
  });

  it("marks Questions when the open questions could not load", async () => {
    renderApp(
      fakeClient({
        open: async () => {
          throw new Error("down");
        },
      }),
    );
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Questions\s*could not load$/ })).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Routing" })).toBeInTheDocument();
  });

  it("keeps the last counts and marks Routing and Questions when a refresh fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const down = async (): Promise<never> => {
      throw new Error("down");
    };
    let sightings = async () => [sighting()];
    let open = async () => [question()];
    renderApp(fakeClient({ sightings: () => sightings(), open: () => open() }));
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Routing\s*1\s*open$/ })).toBeInTheDocument();
    expect(await within(side).findByRole("link", { name: /^Questions\s*1\s*open$/ })).toBeInTheDocument();

    sightings = down;
    open = down;
    await reload();
    expect(within(side).getByRole("link", { name: /^Routing\s*1\s*open\s*could not load$/ })).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: /^Questions\s*1\s*open\s*could not load$/ })).toBeInTheDocument();
  });

  it("takes a decided sighting out of the Routing count at once", async () => {
    const user = userEvent.setup();
    renderApp(
      fakeClient({ sightings: async () => [sighting()], decide: async () => sighting({ status: "dismissed" }) }),
      "/inbox/routing",
    );
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Routing\s*1\s*open$/ })).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Dismiss" }));
    expect(await within(side).findByRole("link", { name: "Routing" })).toBeInTheDocument();
  });

  it("takes an answered question out of the Questions page and the Questions count at once", async () => {
    const user = userEvent.setup();
    // Only the first load gives the question. A page with a load of its own gets a list that is not the list of the count.
    let loads = 0;
    renderApp(
      fakeClient({
        runs: async () => [run()],
        open: async () => (++loads === 1 ? [question()] : []),
        answer: async () => question({ status: "answered" }),
      }),
      "/inbox/questions",
    );
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Questions\s*1\s*open$/ })).toBeInTheDocument();
    const card = await screen.findByRole("article", { name: "Which store holds agent messages?" });
    await user.click(within(card).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(card).getByRole("button", { name: "Confirm answer" }));
    expect(await screen.findByText("No open questions.")).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Questions" })).toBeInTheDocument();
  });

  it("shows the error on the Questions page and marks Questions when the open questions could not load", async () => {
    // Only the first load fails. A page with a load of its own gets a result that is not the result of the count.
    let loads = 0;
    renderApp(
      fakeClient({
        runs: async () => [run()],
        open: async () => {
          if (++loads === 1) throw new Error("down");
          return [question()];
        },
      }),
      "/inbox/questions",
    );
    const side = screen.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Questions\s*could not load$/ })).toBeInTheDocument();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load: down");
    expect(screen.queryByRole("article")).toBeNull();
  });
});

describe("old pages", () => {
  for (const path of ["/runs", "/decisions", "/agents"]) {
    it(`sends ${path} to the watches in scoping`, async () => {
      renderApp(fakeClient(), path);
      expect(await screen.findByRole("heading", { level: 1, name: "Scoping" })).toBeInTheDocument();
      const side = screen.getByRole("navigation", { name: "Main" });
      expect(within(side).getByRole("link", { name: "Scoping" })).toHaveAttribute("aria-current", "page");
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
    expect(within(nav!).getByRole("link", { name: "Dashboard" })).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(popup()).not.toBeInTheDocument();
    expect(menuButton()).toHaveAttribute("aria-expanded", "false");
    expect(menuButton()).toHaveFocus();
  });

  it("closes on link click, navigates and marks the new link", async () => {
    const user = userEvent.setup();
    renderApp(fakeClient());
    await user.click(menuButton());
    await user.click(within(popup()!).getByRole("link", { name: "Done" }));

    expect(popup()).not.toBeInTheDocument();
    expect(menuButton()).toHaveFocus();
    expect(screen.getByRole("heading", { level: 1, name: "Done" })).toBeInTheDocument();
    await user.click(menuButton());
    expect(within(popup()!).getByRole("link", { name: "Done" })).toHaveAttribute("aria-current", "page");
  });

  it("closes on a click outside the popup", async () => {
    const user = userEvent.setup();
    renderApp(fakeClient());
    await user.click(menuButton());
    await user.click(screen.getByRole("heading", { level: 1 }));
    expect(popup()).not.toBeInTheDocument();
  });
});
