import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigationType } from "react-router";
import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@watchtower/contract";
import { App } from "./App.tsx";
import { ChangesProvider } from "./changes.tsx";
import { ClientProvider } from "./client.tsx";
import { LAST_TEAM_KEY, switchPath, teamPath } from "./team.tsx";
import { chatWithRuns, extraction, run, runnerState, settingsVersion, watch } from "./test/fixtures.ts";
import { changes, fakeClient, setupUser } from "./test/render.tsx";

type Overrides = Parameters<typeof fakeClient>[0];

// The watch page as getWatch gives it, for a watch of the team.
const watchOf = (team: string, id = "w1") => ({
  ...watch({ id, team, issue: `${team}-3` }),
  messageWaits: false,
  answerWaits: false,
  latestRunUnstarted: false,
  draftWaitRunId: null,
  issueStatus: null as string | null,
  suggestions: [],
  searches: [],
  usage: null,
  runs: [],
});

// Two teams by default: NS and WT, in the order of GET /runners.
const twoTeams = (over: Overrides = {}): Overrides => ({ runners: async () => [runnerState("NS"), runnerState("WT")], ...over });

// The app at the path, and the path of the router after each change.
function renderAt(path: string, over: Overrides = twoTeams()) {
  const client = fakeClient(over);
  const at = { path: "" };
  function Spy() {
    const { pathname, search } = useLocation();
    at.path = pathname + search;
    return null;
  }
  render(
    <ClientProvider client={client}>
      <ChangesProvider source={changes}>
        <MemoryRouter initialEntries={[path]}>
          <App />
          <Spy />
        </MemoryRouter>
      </ChangesProvider>
    </ClientProvider>,
  );
  return { client, at };
}

const side = () => within(screen.getByRole("complementary"));
const switcher = () => side().getByRole("button", { name: /^Team of the pages/ });
// The team that the switcher shows: the name of its button.
const expectTeam = (team: string) => expect(switcher()).toHaveAccessibleName(`Team of the pages: ${team}`);
// The links of the teams in the open list of the switcher.
const teamLinks = (scope = side()) => within(scope.getByRole("list", { name: "Teams" })).getAllByRole("link");
const expectAt = (at: { path: string }, path: string) => waitFor(() => expect(at.path).toBe(path));

describe("teamPath", () => {
  it("puts the lowercase key of the team before the path, and gives the Dashboard of the team for /", () => {
    expect(teamPath("WT", "/inbox/questions")).toBe("/wt/inbox/questions");
    expect(teamPath("NS", "/")).toBe("/ns");
  });
});

describe("switchPath", () => {
  it("keeps the path of a list, and gives the Dashboard for the page of an item", () => {
    expect(switchPath("/wt/inbox/questions", "NS")).toBe("/ns/inbox/questions");
    expect(switchPath("/wt/dashboard", "NS")).toBe("/ns/dashboard");
    expect(switchPath("/wt/watches/done", "NS")).toBe("/ns/watches/done");
    expect(switchPath("/wt/settings/bundles/wt/edit", "NS")).toBe("/ns/settings/bundles/wt/edit");
    expect(switchPath("/wt/watches/w1", "NS")).toBe("/ns/dashboard");
    expect(switchPath("/wt/chats/c1", "NS")).toBe("/ns/dashboard");
    expect(switchPath("/wt/runs/r1", "NS")).toBe("/ns/dashboard");
    expect(switchPath("/wt/issues/WT-1", "NS")).toBe("/ns/dashboard");
    expect(switchPath("/wt/settings/versions/3", "NS")).toBe("/ns/dashboard");
  });
});

describe("an old URL of a list, with no team", () => {
  it("/ goes to /wt/dashboard when the browser has no last team", async () => {
    const { at } = renderAt("/");
    await expectAt(at, "/wt/dashboard");
  });

  it("/ goes to the Dashboard of the last team of the browser", async () => {
    localStorage.setItem(LAST_TEAM_KEY, "NS");
    const { at } = renderAt("/");
    await expectAt(at, "/ns/dashboard");
  });

  it("goes to the same path and query under the last team", async () => {
    localStorage.setItem(LAST_TEAM_KEY, "NS");
    const { at } = renderAt("/inbox/questions");
    await expectAt(at, "/ns/inbox/questions");
    const ops = renderAt("/ops?tab=stacks");
    await expectAt(ops.at, "/ns/ops?tab=stacks");
  });

  it("goes to /wt when the last team is not in the teams of GET /runners", async () => {
    localStorage.setItem(LAST_TEAM_KEY, "AB");
    const { at } = renderAt("/watches/scoping");
    await expectAt(at, "/wt/watches/scoping");
  });
});

describe("an old URL of the settings", () => {
  it("/settings/:team goes to /:team/settings", async () => {
    const { at } = renderAt("/settings/NS");
    await expectAt(at, "/ns/settings");
  });

  it("/settings/:team/versions/:n goes to /:team/settings/versions/:n", async () => {
    const { at } = renderAt("/settings/WT/versions/3");
    await expectAt(at, "/wt/settings/versions/3");
  });

  it("/bundles/* and /settings/bundles/* go to the bundles under the settings of the last team", async () => {
    localStorage.setItem(LAST_TEAM_KEY, "NS");
    const { at } = renderAt("/bundles/wt");
    await expectAt(at, "/ns/settings/bundles/wt");
    const edit = renderAt("/settings/bundles/wt/edit");
    await expectAt(edit.at, "/ns/settings/bundles/wt/edit");
  });
});

describe("an old URL of an item, with no team", () => {
  it("/watches/:id loads the watch and goes to the page under its team", async () => {
    const { at, client } = renderAt("/watches/w1", twoTeams({ getWatch: async () => watchOf("NS") }));
    await expectAt(at, "/ns/watches/w1");
    expect(client.watches.get).toHaveBeenCalledWith("w1");
  });

  it("/chats/:id loads the chat and goes to the page under its team", async () => {
    const { at } = renderAt("/chats/c1", twoTeams({ getChat: async () => chatWithRuns({ id: "c1", team: "NS" }) }));
    await expectAt(at, "/ns/chats/c1");
  });

  it("/watches/:id that no watch has goes on to the chat with the ID under its team", async () => {
    const gone = () => Promise.reject(new ApiRequestError(404, { error: "watch not found" }));
    const { at } = renderAt("/watches/c1", twoTeams({ getWatch: gone, getChat: async () => chatWithRuns({ id: "c1", team: "NS" }) }));
    await expectAt(at, "/ns/chats/c1");
  });

  it("/watches/:id that no watch and no chat has shows watch not found under the last team", async () => {
    const gone = () => Promise.reject(new ApiRequestError(404, { error: "watch not found" }));
    const { at } = renderAt("/watches/w404", twoTeams({ getWatch: gone }));
    expect(await within(screen.getByRole("main")).findByRole("alert")).toHaveTextContent("watch not found");
    expect(at.path).toBe("/wt/watches/w404");
  });

  it("/runs/:id loads the run and goes to the page of its watch under the team of the watch", async () => {
    const { at } = renderAt("/runs/r1", twoTeams({ getRun: async () => run({ id: "r1", watchId: "w1", issue: "NS-3" }), getWatch: async () => watchOf("NS") }));
    await expectAt(at, "/ns/watches/w1");
  });

  it("/runs/:id of a run with no issue loads the watch for its team", async () => {
    const { at } = renderAt(
      "/runs/r1",
      twoTeams({ getRun: async () => run({ id: "r1", watchId: "w1", issue: null }), getWatch: async () => ({ ...watchOf("NS"), issue: null }) }),
    );
    await expectAt(at, "/ns/watches/w1");
  });

  it("/issues/:key goes to the page under the team of the key", async () => {
    const { at } = renderAt("/issues/NS-3");
    await expectAt(at, "/ns/issues/NS-3");
  });

  it("/issues/-1 shows Not found", async () => {
    const { at } = renderAt("/issues/-1");
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
    expect(at.path).toBe("/issues/-1");
  });
});

describe("the page of an item under another team", () => {
  it("/ns/watches/:id of a WT watch goes to /wt/watches/:id", async () => {
    const { at } = renderAt("/ns/watches/w1", twoTeams({ getWatch: async () => watchOf("WT") }));
    await expectAt(at, "/wt/watches/w1");
    expect(await screen.findByRole("heading", { level: 1, name: /WT-3/ })).toBeInTheDocument();
  });

  it("/ns/chats/:id of a WT chat goes to /wt/chats/:id", async () => {
    const { at } = renderAt("/ns/chats/c1", twoTeams({ getChat: async () => chatWithRuns({ id: "c1", team: "WT" }) }));
    await expectAt(at, "/wt/chats/c1");
  });

  it("/ns/runs/:id of a run of a WT watch goes to /wt/watches/:id", async () => {
    const { at } = renderAt("/ns/runs/r1", twoTeams({ getRun: async () => run({ id: "r1", watchId: "w1", issue: "WT-3" }), getWatch: async () => watchOf("WT") }));
    await expectAt(at, "/wt/watches/w1");
  });

  it("/ns/issues/WT-1 goes to /wt/issues/WT-1", async () => {
    const { at } = renderAt("/ns/issues/WT-1");
    await expectAt(at, "/wt/issues/WT-1");
  });

  it("shows the watch of a team with no runner report under that team, and keeps the last team", async () => {
    localStorage.setItem(LAST_TEAM_KEY, "NS");
    const { at } = renderAt("/xy/watches/w1", twoTeams({ getWatch: async () => watchOf("XY") }));
    expect(await screen.findByRole("heading", { level: 1, name: /XY-3/ })).toBeInTheDocument();
    expect(at.path).toBe("/xy/watches/w1");
    expectTeam("XY");
    fireEvent.click(switcher());
    await waitFor(() => expect(teamLinks()).toHaveLength(3));
    expect(localStorage.getItem(LAST_TEAM_KEY)).toBe("NS");
  });
});

describe("a team that is not in the teams of GET /runners", () => {
  it("shows the not found page after the load", async () => {
    renderAt("/xx/inbox/questions");
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
    expect(within(screen.getByRole("main")).getByRole("link", { name: "Go to Dashboard" })).toHaveAttribute("href", "/wt/dashboard");
  });

  it("/xy/settings shows the settings form of XY, a team with no runner report, and keeps the last team", async () => {
    localStorage.setItem(LAST_TEAM_KEY, "NS");
    const { at } = renderAt("/xy/settings");
    const main = within(screen.getByRole("main"));
    expect(await main.findByRole("form", { name: "Settings of team XY" })).toBeInTheDocument();
    expect(main.queryByRole("combobox", { name: "Team" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Page not found" })).not.toBeInTheDocument();
    expect(at.path).toBe("/xy/settings");
    expect(localStorage.getItem(LAST_TEAM_KEY)).toBe("NS");
  });

  it("/xy/settings/versions/1 shows the version page of XY, a team with no runner report", async () => {
    const v1 = settingsVersion({ team: "XY", number: 1 });
    renderAt("/xy/settings/versions/1", twoTeams({ settingsVersion: async () => v1, settingsVersions: async () => [v1] }));
    expect(await screen.findByRole("heading", { level: 1, name: "Settings of XY v1" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Page not found" })).not.toBeInTheDocument();
  });

  it("/xy/settings/tokens of a team with no runner report shows the not found page", async () => {
    renderAt("/xy/settings/tokens");
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
  });

  it("shows the page of a team of GET /runners", async () => {
    renderAt("/ns/inbox/questions");
    expect(await screen.findByRole("heading", { level: 1, name: "Questions" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Page not found" })).not.toBeInTheDocument();
  });

  it("waits for the load of GET /runners before it says not found", async () => {
    let load: (list: ReturnType<typeof runnerState>[]) => void = () => {};
    renderAt("/ns/inbox/questions", { runners: () => new Promise((resolve) => (load = resolve)) });
    expect(await screen.findByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Page not found" })).not.toBeInTheDocument();
    load([runnerState("NS"), runnerState("WT")]);
    expect(await screen.findByRole("heading", { level: 1, name: "Questions" })).toBeInTheDocument();
  });
});

describe("a failed load of GET /runners", () => {
  it("a failed load of GET /runners keeps the last team", async () => {
    localStorage.setItem(LAST_TEAM_KEY, "NS");
    const down = { runners: () => Promise.reject(new Error("the api is down")) };
    const { at } = renderAt("/", down);
    await expectAt(at, "/ns/dashboard");
    const inbox = renderAt("/inbox/questions", down);
    await expectAt(inbox.at, "/ns/inbox/questions");
    // A page of WT shows, but it does not write the last team while the teams are not known.
    renderAt("/wt/ops", down);
    expect(await screen.findAllByRole("heading", { level: 1, name: "Ops" })).not.toHaveLength(0);
    expect(localStorage.getItem(LAST_TEAM_KEY)).toBe("NS");
  });

  it("a failed load of GET /runners does not say not found", async () => {
    let runners = (): Promise<ReturnType<typeof runnerState>[]> => Promise.reject(new Error("the api is down"));
    renderAt("/ns/inbox/questions", { runners: () => runners() });
    expect(await within(screen.getByRole("main")).findByRole("alert")).toHaveTextContent("Could not load the teams: the api is down");
    expect(screen.queryByRole("heading", { name: "Page not found" })).not.toBeInTheDocument();
    expectTeam("NS");
    runners = async () => [runnerState("NS"), runnerState("WT")];
    await act(async () => changes.ready());
    expect(await screen.findByRole("heading", { level: 1, name: "Questions" })).toBeInTheDocument();
    await waitFor(() => expect(localStorage.getItem(LAST_TEAM_KEY)).toBe("NS"));
  });

  it("the first segment of an old URL is not a team: the nav has the last team", async () => {
    localStorage.setItem(LAST_TEAM_KEY, "NS");
    let failed = false;
    const down = {
      runners: () => {
        failed = true;
        return Promise.reject(new Error("the api is down"));
      },
    };
    renderAt("/issues/-1", down);
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
    await waitFor(() => expect(failed).toBe(true));
    await act(async () => {});
    expectTeam("NS");
    expect(side().getByRole("link", { name: "Watch Tower, Dashboard" })).toHaveAttribute("href", "/ns/dashboard");
  });

  it("the nav of an old URL of an item has the last team while the item loads", async () => {
    localStorage.setItem(LAST_TEAM_KEY, "NS");
    let failed = false;
    const down = {
      runners: () => {
        failed = true;
        return Promise.reject(new Error("the api is down"));
      },
      getWatch: () => new Promise<never>(() => {}),
    };
    const { at } = renderAt("/watches/w1", down);
    await waitFor(() => expect(failed).toBe(true));
    await act(async () => {});
    expect(at.path).toBe("/watches/w1");
    expectTeam("NS");
    expect(side().getByRole("link", { name: "Watch Tower, Dashboard" })).toHaveAttribute("href", "/ns/dashboard");
  });
});

describe("a link to an item", () => {
  // The Extractions page of a team lists the extractions that file into the team, also from a watch of another team.
  it("goes to the page under the team of the item, so a link to a WT watch from an NS page switches to WT", async ({ signal }) => {
    const user = setupUser(signal);
    const { at } = renderAt(
      "/ns/inbox/extractions",
      twoTeams({
        // A run of the WT watch w1 found work for NS.
        allExtractions: async () => [extraction({ id: "e1", watchId: "w1", team: "NS", title: "Work for NS" })],
        watches: async () => [watch({ id: "w1", team: "WT", issue: "WT-3" })],
        getWatch: async () => watchOf("WT", "w1"),
      }),
    );
    const card = await within(screen.getByRole("main")).findByRole("article", { name: "Work for NS" });
    await user.click(within(card).getByRole("link", { name: "Open the watch" }));
    await expectAt(at, "/wt/watches/w1");
    expect(await screen.findByRole("heading", { level: 1, name: /WT-3/ })).toBeInTheDocument();
    expectTeam("WT");
    expect(side().getByRole("link", { name: "Watch Tower, Dashboard" })).toHaveAttribute("href", "/wt/dashboard");
    expect(localStorage.getItem(LAST_TEAM_KEY)).toBe("WT");
  });
});

describe("the switcher", () => {
  it("is closed when the page loads, and its button shows the team of the page", async () => {
    renderAt("/ns/ops");
    await waitFor(() => expectTeam("NS"));
    expect(switcher()).toHaveAttribute("aria-expanded", "false");
    expect(side().queryByRole("list", { name: "Teams" })).not.toBeInTheDocument();
  });

  it("opens and closes on a click or on Enter, and aria-expanded follows", async ({ signal }) => {
    const user = setupUser(signal);
    renderAt("/ns/ops");
    await user.click(switcher());
    expect(switcher()).toHaveAttribute("aria-expanded", "true");
    expect(side().getByRole("list", { name: "Teams" })).toHaveAttribute("id", switcher().getAttribute("aria-controls"));
    await user.click(switcher());
    expect(switcher()).toHaveAttribute("aria-expanded", "false");
    expect(side().queryByRole("list", { name: "Teams" })).not.toBeInTheDocument();
    switcher().focus();
    await user.keyboard("{Enter}");
    expect(switcher()).toHaveAttribute("aria-expanded", "true");
    expect(side().getByRole("list", { name: "Teams" })).toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(switcher()).toHaveAttribute("aria-expanded", "false");
  });

  it("lists the teams of GET /runners with the link of the page under each team, and marks the team of the page", async ({ signal }) => {
    const user = setupUser(signal);
    renderAt("/ns/ops");
    await user.click(switcher());
    await waitFor(() => expect(teamLinks().map((a) => a.textContent)).toEqual(["NS", "WT"]));
    const [ns, wt] = teamLinks();
    expect(ns).toHaveAttribute("href", "/ns/ops");
    expect(ns).toHaveAttribute("aria-current", "true");
    expect(wt).toHaveAttribute("href", "/wt/ops");
    expect(wt).not.toHaveAttribute("aria-current");
  });

  it("does not change the location while the user tabs and presses arrow keys over the team links, until Enter on a link", async ({ signal }) => {
    const user = setupUser(signal);
    const { at } = renderAt("/wt/inbox/questions");
    await expectAt(at, "/wt/inbox/questions");
    switcher().focus();
    await user.keyboard("{ArrowDown}{ArrowUp}");
    expect(at.path).toBe("/wt/inbox/questions");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(teamLinks()).toHaveLength(2));
    const [ns, wt] = teamLinks();
    await user.tab();
    expect(ns).toHaveFocus();
    await user.keyboard("{ArrowDown}{ArrowRight}");
    await user.tab();
    expect(wt).toHaveFocus();
    await user.keyboard("{ArrowUp}{ArrowLeft}");
    await user.tab({ shift: true });
    expect(ns).toHaveFocus();
    expect(at.path).toBe("/wt/inbox/questions");
    await user.keyboard("{Enter}");
    await expectAt(at, "/ns/inbox/questions");
  });

  it("on a list page, a click on a team goes to the same path under that team and closes the list", async ({ signal }) => {
    const user = setupUser(signal);
    const { at } = renderAt("/wt/inbox/questions");
    await user.click(switcher());
    await waitFor(() => expect(teamLinks()).toHaveLength(2));
    await user.click(side().getByRole("link", { name: "NS" }));
    await expectAt(at, "/ns/inbox/questions");
    expectTeam("NS");
    expect(switcher()).toHaveAttribute("aria-expanded", "false");
    expect(side().queryByRole("list", { name: "Teams" })).not.toBeInTheDocument();
    expect(side().getByRole("link", { name: /^Questions/ })).toHaveAttribute("href", "/ns/inbox/questions");
  });

  it("in the side menu, Enter on a team link gives the focus back to the switcher button", async ({ signal }) => {
    const user = setupUser(signal);
    const { at } = renderAt("/wt/inbox/questions");
    switcher().focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(teamLinks()).toHaveLength(2));
    await user.tab();
    expect(teamLinks()[0]).toHaveFocus();
    await user.keyboard("{Enter}");
    await expectAt(at, "/ns/inbox/questions");
    expect(switcher()).toHaveFocus();
  });

  it("on the page of an item, goes to the Dashboard of the picked team", async ({ signal }) => {
    const user = setupUser(signal);
    const { at } = renderAt("/wt/watches/w1", twoTeams({ getWatch: async () => watchOf("WT") }));
    await screen.findByRole("heading", { level: 1, name: /WT-3/ });
    await user.click(switcher());
    await waitFor(() => expect(teamLinks()).toHaveLength(2));
    await user.click(side().getByRole("link", { name: "NS" }));
    await expectAt(at, "/ns/dashboard");
    expect(await screen.findByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
  });

  it("on a version of the settings, goes to the Dashboard of the picked team", async ({ signal }) => {
    const user = setupUser(signal);
    const v1 = settingsVersion({ team: "WT", number: 1 });
    const { at } = renderAt("/wt/settings/versions/1", twoTeams({ settingsVersion: async () => v1, settingsVersions: async () => [v1] }));
    await screen.findByRole("heading", { level: 1, name: "Settings of WT v1" });
    await user.click(switcher());
    await waitFor(() => expect(teamLinks()).toHaveLength(2));
    await user.click(side().getByRole("link", { name: "NS" }));
    await expectAt(at, "/ns/dashboard");
  });

  it("is in the mobile menu too, and a pick closes the list and the menu", async ({ signal }) => {
    const user = setupUser(signal);
    const { at } = renderAt("/wt/ops");
    await user.click(screen.getByRole("button", { name: "Menu" }));
    const popup = within(document.getElementById("nav-popup")!);
    const button = popup.getByRole("button", { name: "Team of the pages: WT" });
    await user.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(teamLinks(popup)).toHaveLength(2));
    await user.click(popup.getByRole("link", { name: "NS" }));
    await expectAt(at, "/ns/ops");
    expect(screen.getByRole("button", { name: "Menu" })).toHaveAttribute("aria-expanded", "false");
    expect(popup.queryByRole("list", { name: "Teams" })).not.toBeInTheDocument();
  });

  it("in the mobile menu, is closed again each time the menu opens", async ({ signal }) => {
    const user = setupUser(signal);
    renderAt("/wt/ops");
    const menu = screen.getByRole("button", { name: "Menu" });
    await user.click(menu);
    const popup = within(document.getElementById("nav-popup")!);
    await user.click(popup.getByRole("button", { name: /^Team of the pages/ }));
    await waitFor(() => expect(teamLinks(popup)).toHaveLength(2));
    await user.keyboard("{Escape}");
    expect(menu).toHaveAttribute("aria-expanded", "false");
    await user.click(menu);
    expect(popup.getByRole("button", { name: /^Team of the pages/ })).toHaveAttribute("aria-expanded", "false");
    expect(popup.queryByRole("list", { name: "Teams" })).not.toBeInTheDocument();
  });
});

describe("the last team of the browser", () => {
  it("is the team of each visit to a page of a team", async () => {
    renderAt("/ns/ops");
    await waitFor(() => expect(localStorage.getItem(LAST_TEAM_KEY)).toBe("NS"));
  });

  it("does not change on the not found page of a team that is not in the teams", async () => {
    localStorage.setItem(LAST_TEAM_KEY, "NS");
    renderAt("/xx/ops");
    await screen.findByRole("heading", { level: 1, name: "Page not found" });
    expect(localStorage.getItem(LAST_TEAM_KEY)).toBe("NS");
  });
});

describe("the Dashboard of a team", () => {
  it("/wt/dashboard shows the Dashboard of WT, and the app name link is current only on that path", async () => {
    const { at } = renderAt("/wt/dashboard");
    expect(await screen.findByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
    expect(at.path).toBe("/wt/dashboard");
    const dashboard = side().getByRole("link", { name: "Watch Tower, Dashboard" });
    expect(dashboard).toHaveAttribute("href", "/wt/dashboard");
    expect(dashboard).toHaveAttribute("aria-current", "page");
  });

  it("the app name link is not current on another page of the team", async () => {
    renderAt("/wt/inbox/questions");
    await screen.findByRole("heading", { level: 1, name: "Questions" });
    expect(side().getByRole("link", { name: "Watch Tower, Dashboard" })).not.toHaveAttribute("aria-current");
  });

  it("the app name link of the mobile menu bar goes to /<team>/dashboard", async () => {
    renderAt("/ns/ops");
    await waitFor(() =>
      expect(
        screen.getAllByRole("link", { name: "Watch Tower, Dashboard" }).find((l) => l.closest(".topbar") !== null),
      ).toHaveAttribute("href", "/ns/dashboard"),
    );
  });

  it("/wt goes to /wt/dashboard with the query and the hash, and replaces the entry", async () => {
    const client = fakeClient(twoTeams());
    const at = { path: "", hash: "", action: "" };
    function Spy() {
      const { pathname, search, hash } = useLocation();
      at.path = pathname + search;
      at.hash = hash;
      at.action = useNavigationType();
      return null;
    }
    render(
      <ClientProvider client={client}>
        <ChangesProvider source={changes}>
          <MemoryRouter initialEntries={["/wt?a=1#top"]}>
            <App />
            <Spy />
          </MemoryRouter>
        </ChangesProvider>
      </ClientProvider>,
    );
    await expectAt(at, "/wt/dashboard?a=1");
    expect(at.hash).toBe("#top");
    expect(at.action).toBe("REPLACE");
    expect(await screen.findByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
  });

  it("/xx/dashboard of a team that is not in the teams shows the not found page after the load", async () => {
    renderAt("/xx/dashboard");
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 1, name: "Dashboard" })).not.toBeInTheDocument();
  });

  describe("a team OPS, whose key is the first segment of an old URL", () => {
    const withOps = () => twoTeams({ runners: async () => [runnerState("NS"), runnerState("OPS"), runnerState("WT")] });

    it("/ops/dashboard shows the Dashboard of OPS and its nav", async () => {
      const { at } = renderAt("/ops/dashboard", withOps());
      expect(await screen.findByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
      await waitFor(() => expectTeam("OPS"));
      expect(side().getByRole("link", { name: "Watch Tower, Dashboard" })).toHaveAttribute("href", "/ops/dashboard");
      expect(side().getByRole("link", { name: /^Questions/ })).toHaveAttribute("href", "/ops/inbox/questions");
      expect(at.path).toBe("/ops/dashboard");
      await waitFor(() => expect(localStorage.getItem(LAST_TEAM_KEY)).toBe("OPS"));
    });

    it("/ops is still an old URL: it goes to the Ops page of the last team", async () => {
      localStorage.setItem(LAST_TEAM_KEY, "NS");
      const { at } = renderAt("/ops", withOps());
      await expectAt(at, "/ns/ops");
    });
  });
});
