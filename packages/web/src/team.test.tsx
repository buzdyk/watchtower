import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigationType } from "react-router";
import { describe, expect, it } from "vitest";
import { ApiRequestError, CONTRACT_STOP_LEAD, type RunnerReport } from "@watchtower/contract";
import { App } from "./App.tsx";
import { switcherName } from "./components/TeamSwitcher.tsx";
import { ChangesProvider } from "./changes.tsx";
import { ClientProvider } from "./client.tsx";
import { LAST_TEAM_KEY, switchPath, teamPath } from "./team.tsx";
import { chatWithRuns, extraction, inProgressWatch, issue, question, run, runnerState, settingsVersion, watch } from "./test/fixtures.ts";
import { axeViolations } from "./test/a11y.ts";
import { changes, fakeClient, setupUser, teamRowsOf } from "./test/render.tsx";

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

// Two teams by default: NS and WT, in the order of GET /runners. fakeClient gives GET /teams a row of each.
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
// The name of the switcher button starts with the word Team and the team, then the summary of the other teams.
const SWITCHER = /^Team [A-Z]+(\.|$)/;
const switcher = () => side().getByRole("button", { name: SWITCHER });
// The team that the switcher shows: the start of the name of its button.
const expectTeam = (team: string) => expect(switcher().getAttribute("aria-label")).toMatch(new RegExp(`^Team ${team}(\\.|$)`));
// The links of the teams in the open dialog of the switcher.
const teamLinks = (scope = side()) => within(scope.getByRole("dialog", { name: "Teams" })).getAllByRole("link");
// The link of a team in the dialog of the switcher, by the start of its name: the team, then its signals. The dialog
// opens first when it is closed.
const teamLink = (team: string) => {
  if (side().queryByRole("dialog", { name: "Teams" }) === null) fireEvent.click(switcher());
  return within(side().getByRole("dialog", { name: "Teams" })).getByRole("link", { name: new RegExp(`^${team},`) });
};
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

  it("goes to /wt when the last team is not in the teams of GET /teams", async () => {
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

  it.each([
    ["/watches/w1", "Watch"],
    ["/chats/c1", "Chat"],
    ["/issues/WT-86", "WT-86"],
  ])("%s shows the title %s while the load of the item does not end", async (path, name) => {
    const pending = () => new Promise<never>(() => {});
    const { at } = renderAt(path, twoTeams({ getWatch: pending, getChat: pending, getIssue: pending }));
    const heading = await within(screen.getByRole("main")).findByRole("heading", { level: 1, name });
    expect(heading).toHaveAttribute("id", "page-title");
    expect(heading.closest("section")).toHaveAttribute("aria-labelledby", "page-title");
    // The header of the page of an item gives the heading its size: the heading keeps it when the page follows.
    expect(heading.closest("header")).toHaveClass("watch-header");
    expect(at.path).toBe(path);
  });

  // jsdom does not apply the style sheet, so the test reads the rule. The copy button is its icon of 16px and its
  // padding: the strut gives a title line with no button the same height, so the heading does not move down when
  // the header of the item follows the title of the redirect.
  it("gives a title line with no copy button the height of the copy button", () => {
    const css = readFileSync(resolve(import.meta.dirname, "styles.css"), "utf8");
    expect(css).toMatch(/button\.copy-button \{[^}]*padding: var\(--space-1\);/);
    expect(css).toMatch(/\.title-line::before \{[^}]*height: calc\(16px \+ 2 \* var\(--space-1\)\);/);
    expect(css).toMatch(/\.title-line::before \{[^}]*content: "";/);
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

  // Team NS syncs the issues of Linear team DEV: the team is of the row, not the prefix of the key.
  it("/issues/:key loads the issue and goes to the page under the team of its row", async () => {
    const { at, client } = renderAt("/issues/DEV-4", twoTeams({ getIssue: async () => issue({ key: "DEV-4", team: "NS" }) }));
    await expectAt(at, "/ns/issues/DEV-4");
    expect(client.issues.get).toHaveBeenCalledWith("DEV-4");
  });

  it("/issues/:key of a key with no row, or after a failed load, goes to the page under the last team", async () => {
    localStorage.setItem(LAST_TEAM_KEY, "NS");
    const { at } = renderAt("/issues/DEV-4");
    await expectAt(at, "/ns/issues/DEV-4");
    cleanup();
    const failed = renderAt("/issues/DEV-5", twoTeams({ getIssue: async () => Promise.reject(new ApiRequestError(500, { error: "boom" })) }));
    await expectAt(failed.at, "/ns/issues/DEV-5");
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

  it("/wt/issues/DEV-4 of an NS row goes to /ns/issues/DEV-4", async () => {
    const { at } = renderAt(
      "/wt/issues/DEV-4",
      twoTeams({ issues: async () => [issue({ key: "DEV-4", team: "NS" })], getIssue: async () => issue({ key: "DEV-4", team: "NS" }) }),
    );
    await expectAt(at, "/ns/issues/DEV-4");
  });

  it("/dev/issues/DEV-4 of an NS row goes to /ns/issues/DEV-4: dev is not a team", async () => {
    const { at } = renderAt(
      "/dev/issues/DEV-4",
      twoTeams({ issues: async () => [issue({ key: "DEV-4", team: "NS" })], getIssue: async () => issue({ key: "DEV-4", team: "NS" }) }),
    );
    await expectAt(at, "/ns/issues/DEV-4");
  });

  it("keeps /ns/issues/DEV-4 for an NS row, and for a key with no row", async () => {
    const getIssue = async () => issue({ key: "DEV-4", team: "NS", title: "Sync DEV" });
    const { at, client } = renderAt("/ns/issues/DEV-4", twoTeams({ issues: async () => [issue({ key: "DEV-4", team: "NS" })], getIssue }));
    expect(await screen.findByRole("heading", { level: 1, name: /DEV-4/ })).toBeInTheDocument();
    await waitFor(() => expect(client.issues.titles).toHaveBeenCalled());
    await act(async () => {});
    expect(at.path).toBe("/ns/issues/DEV-4");
    cleanup();
    const none = renderAt("/ns/issues/DEV-9");
    expect(await screen.findByRole("heading", { level: 1, name: /DEV-9/ })).toBeInTheDocument();
    await waitFor(() => expect(none.client.issues.titles).toHaveBeenCalled());
    await act(async () => {});
    expect(none.at.path).toBe("/ns/issues/DEV-9");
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

describe("a team that is not in the teams of GET /teams", () => {
  it("shows the not found page after the load", async () => {
    renderAt("/xx/inbox/questions");
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
    expect(within(screen.getByRole("main")).getByRole("link", { name: "Go to Dashboard" })).toHaveAttribute("href", "/wt/dashboard");
  });

  it("/xy/settings and /xy/settings/versions/1 of a key with no row in GET /teams show the not found page", async () => {
    renderAt("/xy/settings");
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
    cleanup();
    renderAt("/xy/settings/versions/1");
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
  });

  it("/xy/settings shows the settings form of XY, a team of GET /teams with no runner report, and writes the last team", async () => {
    localStorage.setItem(LAST_TEAM_KEY, "NS");
    const { at } = renderAt("/xy/settings", twoTeams({ teams: async () => teamRowsOf([{ team: "NS" }, { team: "WT" }, { team: "XY" }]) }));
    const main = within(screen.getByRole("main"));
    expect(await main.findByRole("form", { name: "Settings of team XY" })).toBeInTheDocument();
    expect(main.queryByRole("combobox", { name: "Team" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Page not found" })).not.toBeInTheDocument();
    expect(at.path).toBe("/xy/settings");
    await waitFor(() => expect(localStorage.getItem(LAST_TEAM_KEY)).toBe("XY"));
  });

  it("/xy/settings/versions/1 shows the version page of XY, a team of GET /teams with no runner report", async () => {
    const v1 = settingsVersion({ team: "XY", number: 1 });
    const teams = async () => teamRowsOf([{ team: "WT" }, { team: "XY" }]);
    renderAt("/xy/settings/versions/1", twoTeams({ teams, settingsVersion: async () => v1, settingsVersions: async () => [v1] }));
    expect(await screen.findByRole("heading", { level: 1, name: "Settings of XY v1" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Page not found" })).not.toBeInTheDocument();
  });

  it("/xy/settings/tokens and /xy/settings/bundles of a team of GET /teams with no runner report show their pages", async () => {
    const teams = async () => teamRowsOf([{ team: "WT" }, { team: "XY" }]);
    renderAt("/xy/settings/tokens", twoTeams({ teams }));
    expect(await screen.findByRole("form", { name: "New token" })).toBeInTheDocument();
    cleanup();
    renderAt("/xy/settings/bundles", twoTeams({ teams }));
    expect(await screen.findByRole("heading", { level: 1, name: "Settings" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Page not found" })).not.toBeInTheDocument();
  });

  it("/xy/settings/tokens of a team with no row in GET /teams shows the not found page", async () => {
    renderAt("/xy/settings/tokens");
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
  });

  it("shows the page of a team of GET /teams", async () => {
    renderAt("/ns/inbox/questions");
    expect(await screen.findByRole("heading", { level: 1, name: "Questions" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Page not found" })).not.toBeInTheDocument();
  });

  it("waits for the load of GET /teams before it says not found", async () => {
    // GET /runners has loaded NS: only the rows of GET /teams make a team known.
    let load: (list: ReturnType<typeof teamRowsOf>) => void = () => {};
    renderAt("/ns/inbox/questions", twoTeams({ teams: () => new Promise((resolve) => (load = resolve)) }));
    expect(await screen.findByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Page not found" })).not.toBeInTheDocument();
    load(teamRowsOf([{ team: "NS" }, { team: "WT" }]));
    expect(await screen.findByRole("heading", { level: 1, name: "Questions" })).toBeInTheDocument();
  });
});

describe("a failed load of GET /teams", () => {
  it("a failed load of GET /teams keeps the last team", async () => {
    localStorage.setItem(LAST_TEAM_KEY, "NS");
    // GET /runners has loaded: only GET /teams fails.
    const down = twoTeams({ teams: () => Promise.reject(new Error("the api is down")) });
    const { at } = renderAt("/", down);
    await expectAt(at, "/ns/dashboard");
    const inbox = renderAt("/inbox/questions", down);
    await expectAt(inbox.at, "/ns/inbox/questions");
    // A page of WT shows, but it does not write the last team while the teams are not known.
    const ops = renderAt("/wt/ops", down);
    expect(await screen.findAllByRole("heading", { level: 1, name: "Ops" })).not.toHaveLength(0);
    // After the load of GET /runners and the failed load of GET /teams.
    await waitFor(() => expect(ops.client.teams.list).toHaveBeenCalled());
    await act(async () => {});
    expect(localStorage.getItem(LAST_TEAM_KEY)).toBe("NS");
  });

  it("a failed load of GET /teams does not say not found", async () => {
    // GET /runners has loaded NS: only GET /teams fails.
    let teams = (): Promise<ReturnType<typeof teamRowsOf>> => Promise.reject(new Error("the api is down"));
    renderAt("/ns/inbox/questions", twoTeams({ teams: () => teams() }));
    expect(await within(screen.getByRole("main")).findByRole("alert")).toHaveTextContent("Could not load the teams: the api is down");
    expect(screen.queryByRole("heading", { name: "Page not found" })).not.toBeInTheDocument();
    expectTeam("NS");
    teams = async () => teamRowsOf([{ team: "NS" }, { team: "WT" }]);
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
  const dialog = () => side().getByRole("dialog", { name: "Teams" });

  it("is closed when the page loads, and its button shows the team of the page", async () => {
    renderAt("/ns/ops");
    await waitFor(() => expectTeam("NS"));
    expect(switcher()).toHaveAttribute("aria-haspopup", "dialog");
    expect(switcher()).toHaveAttribute("aria-expanded", "false");
    expect(side().queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.for([
    ["a click", "click"],
    ["Enter", "enter"],
  ])("opens a modal dialog of the teams on %s, with the focus on the link of the team of the pages", async ([, how], { signal }) => {
    const user = setupUser(signal);
    renderAt("/wt/ops");
    if (how === "click") await user.click(switcher());
    else {
      switcher().focus();
      await user.keyboard("{Enter}");
    }
    expect(switcher()).toHaveAttribute("aria-expanded", "true");
    expect(dialog()).toHaveAttribute("aria-modal", "true");
    expect(within(dialog()).getByRole("heading", { name: "Teams" })).toBeInTheDocument();
    await waitFor(() => expect(teamLinks()).toHaveLength(2));
    expect(teamLink("WT")).toHaveFocus();
  });

  it("has no axe violations while the dialog is open", async ({ signal }) => {
    const user = setupUser(signal);
    renderAt("/wt/ops");
    await user.click(switcher());
    await waitFor(() => expect(teamLinks()).toHaveLength(2));
    expect(await axeViolations(dialog())).toEqual([]);
  });

  it.for([
    ["Escape", async (user: ReturnType<typeof setupUser>) => user.keyboard("{Escape}")],
    ["Close", async (user: ReturnType<typeof setupUser>) => user.click(within(dialog()).getByRole("button", { name: "Close" }))],
    ["a click on the backdrop", async (user: ReturnType<typeof setupUser>) => user.click(dialog().parentElement!)],
  ] as const)("closes on %s, and gives the focus back to the switcher button", async ([, shut], { signal }) => {
    const user = setupUser(signal);
    const { at } = renderAt("/wt/ops");
    await user.click(switcher());
    await waitFor(() => expect(teamLinks()).toHaveLength(2));
    await shut(user);
    expect(side().queryByRole("dialog")).not.toBeInTheDocument();
    expect(switcher()).toHaveAttribute("aria-expanded", "false");
    expect(switcher()).toHaveFocus();
    expect(at.path).toBe("/wt/ops");
  });

  it("lists the teams of GET /teams with the link of the page under each team, and marks the team of the page", async ({ signal }) => {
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
    expect(wt).toHaveFocus();
    await user.keyboard("{ArrowDown}{ArrowRight}");
    await user.tab({ shift: true });
    expect(ns).toHaveFocus();
    await user.keyboard("{ArrowUp}{ArrowLeft}");
    expect(at.path).toBe("/wt/inbox/questions");
    await user.keyboard("{Enter}");
    await expectAt(at, "/ns/inbox/questions");
  });

  it("on a list page, a click on a team goes to the same path under that team and closes the dialog", async ({ signal }) => {
    const user = setupUser(signal);
    const { at } = renderAt("/wt/inbox/questions");
    await user.click(switcher());
    await waitFor(() => expect(teamLinks()).toHaveLength(2));
    await user.click(side().getByRole("link", { name: /^NS,/ }));
    await expectAt(at, "/ns/inbox/questions");
    expectTeam("NS");
    expect(switcher()).toHaveAttribute("aria-expanded", "false");
    expect(side().queryByRole("dialog")).not.toBeInTheDocument();
    expect(side().getByRole("link", { name: /^Questions/ })).toHaveAttribute("href", "/ns/inbox/questions");
  });

  it("in the side menu, Enter on a team link closes the dialog and gives the focus back to the switcher button", async ({ signal }) => {
    const user = setupUser(signal);
    const { at } = renderAt("/wt/inbox/questions");
    switcher().focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(teamLinks()).toHaveLength(2));
    await user.tab({ shift: true });
    expect(teamLinks()[0]).toHaveFocus();
    await user.keyboard("{Enter}");
    await expectAt(at, "/ns/inbox/questions");
    expect(side().queryByRole("dialog")).not.toBeInTheDocument();
    expect(switcher()).toHaveFocus();
  });

  it("on the page of an item, goes to the Dashboard of the picked team", async ({ signal }) => {
    const user = setupUser(signal);
    const { at } = renderAt("/wt/watches/w1", twoTeams({ getWatch: async () => watchOf("WT") }));
    await screen.findByRole("heading", { level: 1, name: /WT-3/ });
    await user.click(switcher());
    await waitFor(() => expect(teamLinks()).toHaveLength(2));
    await user.click(side().getByRole("link", { name: /^NS,/ }));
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
    await user.click(side().getByRole("link", { name: /^NS,/ }));
    await expectAt(at, "/ns/dashboard");
  });

  it("the link of the team of the pages stays on the page, keeps its query, and closes the dialog", async ({ signal }) => {
    const user = setupUser(signal);
    const { at } = renderAt("/wt/watches/w1?tab=runs", twoTeams({ getWatch: async () => watchOf("WT") }));
    await screen.findByRole("heading", { level: 1, name: /WT-3/ });
    await user.click(switcher());
    await waitFor(() => expect(teamLinks()).toHaveLength(2));
    await user.click(teamLink("WT"));
    await act(async () => {});
    expect(at.path).toBe("/wt/watches/w1?tab=runs");
    expect(side().queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("is in the mobile menu too, and a pick closes the dialog and the menu", async ({ signal }) => {
    const user = setupUser(signal);
    const { at } = renderAt("/wt/ops");
    await user.click(screen.getByRole("button", { name: "Menu" }));
    const popup = within(document.getElementById("nav-popup")!);
    const button = popup.getByRole("button", { name: /^Team WT(\.|$)/ });
    await user.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(teamLinks(popup)).toHaveLength(2));
    await user.click(popup.getByRole("link", { name: /^NS,/ }));
    await expectAt(at, "/ns/ops");
    expect(screen.getByRole("button", { name: "Menu" })).toHaveAttribute("aria-expanded", "false");
    expect(popup.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("in the mobile menu, Escape closes only the dialog, and the dialog is closed again each time the menu opens", async ({ signal }) => {
    const user = setupUser(signal);
    renderAt("/wt/ops");
    const menu = screen.getByRole("button", { name: "Menu" });
    await user.click(menu);
    const popup = within(document.getElementById("nav-popup")!);
    await user.click(popup.getByRole("button", { name: SWITCHER }));
    await waitFor(() => expect(teamLinks(popup)).toHaveLength(2));
    await user.keyboard("{Escape}");
    expect(popup.queryByRole("dialog")).not.toBeInTheDocument();
    expect(menu).toHaveAttribute("aria-expanded", "true");
    expect(popup.getByRole("button", { name: SWITCHER })).toHaveFocus();
    await user.click(popup.getByRole("button", { name: SWITCHER }));
    await waitFor(() => expect(teamLinks(popup)).toHaveLength(2));
    await user.click(menu);
    expect(menu).toHaveAttribute("aria-expanded", "false");
    await user.click(menu);
    expect(popup.getByRole("button", { name: SWITCHER })).toHaveAttribute("aria-expanded", "false");
    expect(popup.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

// The signals of the switcher that cross teams (WT-1001): the questions that wait of each other team, and the dot of the
// runner of each team.
describe("the signals of the switcher", () => {
  const CONTRACT = "7";
  const report = (over: Partial<RunnerReport> = {}): RunnerReport => ({
    claimStop: null, usageLimit: null, repo: null, contract: CONTRACT, slots: null, host: null, code: null, openPrs: null, targetRepo: null, linear: null,
    reportedAt: new Date().toISOString(),
    ...over,
  });
  const held = () => ({ runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const online = (team: string, over: Partial<RunnerReport> = {}) => runnerState(team, { report: report(over), lease: held() });
  const withSignals = (over: Overrides = {}): Overrides =>
    twoTeams({
      runners: async () => [online("NS"), online("WT")],
      health: async () => ({ ok: true, contract: CONTRACT }),
      ...over,
    });
  // The name of the link of a team: the team, the questions that wait and the runner.
  const nameOf = async (team: string) => (await waitFor(() => teamLink(team))).getAttribute("aria-label");
  const dotOf = (team: string) => teamLink(team).querySelector(".runner-dot");

  it("shows the count of the questions that wait of another team, from one load with no team", async () => {
    const open = async () => [
      question({ id: "q1", team: "NS", issue: "NS-1" }),
      question({ id: "q2", team: "NS", issue: "NS-2" }),
      question({ id: "q3", team: "WT", issue: "WT-3" }),
    ];
    const { client } = renderAt("/wt/inbox/questions", withSignals({ open }));
    await waitFor(() => expect(teamLink("NS")).toHaveTextContent("NS2"));
    expect(await nameOf("NS")).toBe("NS, 2 questions wait, runner online");
    expect(within(teamLink("NS")).getByText("2")).toHaveClass("count");
    expect(client.questions.list).toHaveBeenCalledWith({ waits: true });
    // The counts of the nav have their own load, of the team of the pages only.
    expect(client.questions.list).toHaveBeenCalledWith({ waits: true, team: "WT" });
  });

  it("says 1 question waits for one question", async () => {
    renderAt("/wt", withSignals({ open: async () => [question({ team: "NS", issue: "NS-1" })] }));
    await waitFor(() => expect(teamLink("NS")).toHaveTextContent("NS1"));
    expect(await nameOf("NS")).toBe("NS, 1 question waits, runner online");
  });

  it("shows the dot only for the team of the pages, also with questions that wait", async () => {
    renderAt("/wt", withSignals({ open: async () => [question({ team: "WT" }), question({ id: "q2", team: "NS", issue: "NS-1" })] }));
    await waitFor(() => expect(teamLink("NS")).toHaveTextContent("NS1"));
    const wt = teamLink("WT");
    expect(wt).toHaveAttribute("aria-current", "true");
    expect(wt.textContent).toBe("WT");
    expect(wt.querySelector(".count")).toBeNull();
    expect(dotOf("WT")).toHaveClass("runner-dot-online");
    expect(await nameOf("WT")).toBe("WT, runner online");
  });

  it("shows the dot only for another team with no question that waits", async () => {
    renderAt("/wt", withSignals({ open: async () => [question({ team: "WT" })] }));
    await waitFor(() => expect(dotOf("NS")).toHaveClass("runner-dot-online"));
    expect(teamLink("NS").textContent).toBe("NS");
    expect(teamLink("NS").querySelector(".count")).toBeNull();
    expect(await nameOf("NS")).toBe("NS, runner online");
  });

  it("shows online for a runner that holds the lease with no stop", async () => {
    renderAt("/wt", withSignals());
    await waitFor(() => expect(dotOf("NS")).toHaveClass("runner-dot-online"));
    expect(dotOf("NS")).toHaveAttribute("aria-hidden", "true");
    expect(await nameOf("NS")).toBe("NS, runner online");
  });

  it.each([
    ["a released lease", () => runnerState("NS", { report: report(), lease: null })],
    ["an expired lease", () => runnerState("NS", { report: report(), lease: { ...held(), expiresAt: new Date(Date.now() - 1000).toISOString() } })],
    ["no report", () => runnerState("NS", { lease: held() })],
  ])("shows stopped for a runner with %s", async (_, ns) => {
    renderAt("/wt", withSignals({ runners: async () => [ns(), online("WT")] }));
    await waitFor(() => expect(dotOf("NS")).toHaveClass("runner-dot-stopped"));
    expect(await nameOf("NS")).toBe("NS, runner stopped");
    expect(dotOf("WT")).toHaveClass("runner-dot-online");
  });

  it("shows stopped for the team of the page with no row in GET /teams and no runner report", async () => {
    renderAt("/xy/watches/w1", withSignals({ getWatch: async () => watchOf("XY") }));
    await waitFor(() => expect(dotOf("XY")).toHaveClass("runner-dot-stopped"));
    expect(await nameOf("XY")).toBe("XY, runner stopped");
  });

  // A team of GET /teams before the first report of its runner.
  it("lists each row of GET /teams, and shows no runner yet for a team with no runner report, not a stopped runner", async () => {
    const teams = async () => teamRowsOf([{ team: "AB" }, { team: "NS" }, { team: "WT" }]);
    renderAt("/wt", withSignals({ teams }));
    await waitFor(() => expect(teamLink("AB")).toHaveTextContent("ABno runner yet"));
    expect(teamLinks().map((l) => l.textContent?.slice(0, 2))).toEqual(["AB", "NS", "WT"]);
    expect(await nameOf("AB")).toBe("AB, no runner yet");
    expect(dotOf("AB")).not.toHaveAttribute("data-shape");
    expect(within(teamLink("AB")).getByText("no runner yet")).toHaveAttribute("aria-hidden", "true");
    // The summary of the closed button counts no stopped runner for AB.
    fireEvent.click(within(side().getByRole("dialog")).getByRole("button", { name: "Close" }));
    expect(switcher()).toHaveAccessibleName("Team WT");
  });

  it("puts WT first when GET /teams has no row of WT, and lists a new row on a change of teams", async () => {
    let rows = [{ team: "NS" }];
    renderAt("/wt", withSignals({ teams: async () => teamRowsOf(rows) }));
    await waitFor(() => teamLink("NS"));
    expect(teamLinks()).toHaveLength(2);
    expect(teamLinks().map((l) => l.textContent?.slice(0, 2))).toEqual(["WT", "NS"]);
    rows = [{ team: "CD" }, { team: "NS" }];
    await act(async () => changes.change("teams"));
    await waitFor(() => expect(teamLinks().map((l) => l.textContent?.slice(0, 2))).toEqual(["WT", "CD", "NS"]));
  });

  it.each([
    // PROJECT_CONTRACT_STOP of the runner, the reason of the contract stop of a team other than WT.
    ["PROJECT_CONTRACT_STOP", { claimStop: { reason: `${CONTRACT_STOP_LEAD} The supervisor installs the runner package of the api when no run of the team runs, or run the runner action of the Ops page`, since: new Date().toISOString(), retryAt: new Date().toISOString() } }],
    ["an older contract", { contract: "6" }],
  ])("shows a contract stop for a runner with %s", async (_, over) => {
    renderAt("/wt", withSignals({ runners: async () => [online("NS", over), online("WT")] }));
    await waitFor(() => expect(dotOf("NS")).toHaveClass("runner-dot-contract"));
    expect(await nameOf("NS")).toBe("NS, runner stopped at a contract change");
  });

  it("shows online for a runner with a claim stop of another reason: its runner row tells the stop", async () => {
    // A reason of the runner for a claim response body that it cannot read.
    const reason = "The claim response body cannot be read as JSON: Unexpected end of JSON input";
    const claimStop = { reason, since: new Date().toISOString(), retryAt: new Date().toISOString() };
    renderAt("/wt", withSignals({ runners: async () => [online("NS", { claimStop }), online("WT")] }));
    await waitFor(() => expect(dotOf("NS")).toHaveClass("runner-dot-online"));
    expect(await nameOf("NS")).toBe("NS, runner online");
  });

  it("says that the state of the runner is unknown when the runner reports a contract and the contract of the api does not load", async () => {
    renderAt("/wt", withSignals({ runners: async () => [online("NS", { contract: "6" }), online("WT")], health: async () => { throw new Error("down"); } }));
    await waitFor(() => expect(dotOf("NS")).toHaveClass("runner-dot-unknown"));
    expect(dotOf("NS")).not.toHaveClass("runner-dot-online");
    expect(await nameOf("NS")).toBe("NS, runner state unknown");
  });

  it("says that the state of the runner is unknown after a failed reload of the runners", async () => {
    let runners = async () => [online("NS"), online("WT")];
    renderAt("/wt", withSignals({ runners: () => runners() }));
    await waitFor(() => expect(dotOf("NS")).toHaveClass("runner-dot-online"));
    runners = async () => {
      throw new Error("down");
    };
    await act(async () => changes.ready());
    await waitFor(() => expect(dotOf("NS")).toHaveClass("runner-dot-unknown"));
    expect(await nameOf("NS")).toBe("NS, runner state unknown");
  });

  it("says that the count of the questions is unknown when the questions do not load", async () => {
    renderAt("/wt", withSignals({ open: async () => { throw new Error("down"); } }));
    await waitFor(() => expect(within(teamLink("NS")).getByText("could not load")).toBeInTheDocument());
    expect(await nameOf("NS")).toBe("NS, question count unknown, runner online");
    expect(await nameOf("WT")).toBe("WT, runner online");
  });

  it("says that the count of the questions is unknown before the first load of the questions, with no failed mark", async () => {
    renderAt("/wt", withSignals({ open: () => new Promise<never>(() => {}) }));
    await waitFor(() => expect(dotOf("NS")).toHaveClass("runner-dot-online"));
    expect(await nameOf("NS")).toBe("NS, question count unknown, runner online");
    expect(within(teamLink("NS")).queryByText("could not load")).toBeNull();
    expect(teamLink("NS").querySelector(".count")).toBeNull();
  });

  it("says that the count of the questions is unknown after a failed reload, and does not show the old count", async () => {
    let open = async () => [question({ id: "q1", team: "NS", issue: "NS-1" }), question({ id: "q2", team: "NS", issue: "NS-2" })];
    renderAt("/wt", withSignals({ open: () => open() }));
    await waitFor(() => expect(teamLink("NS")).toHaveTextContent("NS2"));
    expect(await nameOf("NS")).toBe("NS, 2 questions wait, runner online");
    open = async () => {
      throw new Error("down");
    };
    await act(async () => changes.ready());
    await waitFor(() => expect(within(teamLink("NS")).getByText("could not load")).toBeInTheDocument());
    expect(await nameOf("NS")).toBe("NS, question count unknown, runner online");
    expect(teamLink("NS")).not.toHaveTextContent("NS2");
  });

  it("says that the state of the runner is unknown when the runners do not load", async () => {
    renderAt("/wt", withSignals({ runners: async () => { throw new Error("down"); } }));
    await waitFor(() => expect(dotOf("WT")).toHaveClass("runner-dot-unknown"));
    expect(await nameOf("WT")).toBe("WT, runner state unknown");
  });

  // The closed button shows the signals of the other teams (WT-874): the total of their open questions as a count, and a
  // mark when the runner of another team is not online.
  const button = () => switcher();
  const stopped = (team: string) => runnerState(team, { report: report(), lease: null });

  it("shows an open NS question on the closed button while the team of the pages is WT", async () => {
    const open = async () => [
      question({ id: "q1", team: "NS", issue: "NS-1" }),
      question({ id: "q2", team: "NS", issue: "NS-2" }),
      question({ id: "q3", team: "WT", issue: "WT-3" }),
    ];
    renderAt("/wt/inbox/questions", withSignals({ open }));
    await waitFor(() => expect(button()).toHaveAccessibleName("Team WT. 2 open questions in other teams"));
    expect(button()).toHaveAttribute("aria-expanded", "false");
    expect(side().queryByRole("dialog", { name: "Teams" })).toBeNull();
    expect(button().querySelector(".count")).toHaveTextContent("2");
    expect(button().querySelector(".count")).toHaveAttribute("aria-hidden", "true");
    expect(button().querySelector(".runner-dot")).toBeNull();
  });

  it.each([
    ["stopped", stopped("NS")],
    ["at a contract stop", online("NS", { contract: "6" })],
  ])("marks the closed button when the runner of another team is %s", async (_, ns) => {
    renderAt("/wt", withSignals({ runners: async () => [ns, online("WT")] }));
    await waitFor(() => expect(button()).toHaveAccessibleName("Team WT. 1 stopped runner in other teams"));
    expect(button().querySelector(".runner-dot")).toHaveClass("runner-dot-stopped");
    expect(button().querySelector(".runner-dot")).toHaveAttribute("aria-hidden", "true");
    expect(button().querySelector(".count")).toBeNull();
  });

  it("gives the closed button both parts of the summary", async () => {
    renderAt("/wt", withSignals({ runners: async () => [stopped("NS"), online("WT")], open: async () => [question({ team: "NS", issue: "NS-1" })] }));
    await waitFor(() => expect(button()).toHaveAccessibleName("Team WT. 1 open question and 1 stopped runner in other teams"));
    expect(button().querySelector(".count")).toHaveTextContent("1");
    expect(button().querySelector(".runner-dot-stopped")).not.toBeNull();
  });

  it("shows no summary for the questions and the runner of the team of the pages", async () => {
    renderAt("/wt", withSignals({ runners: async () => [online("NS"), stopped("WT")], open: async () => [question({ team: "WT" })] }));
    await waitFor(() => expect(teamLink("WT").querySelector(".runner-dot")).toHaveClass("runner-dot-stopped"));
    fireEvent.click(button());
    expect(button()).toHaveAccessibleName("Team WT");
    expect(button().querySelector(".count")).toBeNull();
    expect(button().querySelector(".runner-dot")).toBeNull();
  });

  it("shows no summary before the loads of the runners and the questions", async () => {
    renderAt("/wt", withSignals({ runners: () => new Promise<never>(() => {}), open: () => new Promise<never>(() => {}) }));
    await waitFor(() => expectTeam("WT"));
    expect(button()).toHaveAccessibleName("Team WT");
    expect(button().querySelector(".runner-dot")).toBeNull();
  });

  it("names more than one question and runner in the plural", () => {
    expect(switcherName("WT", 3, 2)).toBe("Team WT. 3 open questions and 2 stopped runners in other teams");
    expect(switcherName("NS", 0, 0)).toBe("Team NS");
  });

  // The color is not the only sign of the state (WCAG 1.4.1): each state has its shape.
  const SHAPES = { online: "dot", stopped: "ring", contract: "square", unknown: "dashed-ring" };
  it("gives each of the four states of the dot a different shape", () => {
    expect(new Set(Object.values(SHAPES)).size).toBe(4);
  });

  it.each([
    ["online", withSignals()],
    ["stopped", withSignals({ runners: async () => [runnerState("NS", { report: report(), lease: null }), online("WT")] })],
    ["contract", withSignals({ runners: async () => [online("NS", { contract: "6" }), online("WT")] })],
    ["unknown", withSignals({ runners: async () => [online("NS", { contract: "6" }), online("WT")], health: async () => { throw new Error("down"); } })],
  ] as const)("shows the shape of the state %s", async (state, over) => {
    renderAt("/wt", over);
    await waitFor(() => expect(dotOf("NS")).toHaveClass(`runner-dot-${state}`));
    expect(dotOf("NS")).toHaveAttribute("data-shape", SHAPES[state]);
  });

  // jsdom applies no media query, so the test reads the rule of styles.css.
  it("keeps the fill of the dot and the square in forced-colors mode, where the browser removes the background colors", () => {
    const css = readFileSync(resolve(import.meta.dirname, "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const forced = /@media\s*\(forced-colors:\s*active\)\s*\{([\s\S]*?\})\s*\}/.exec(css)?.[1] ?? "";
    for (const shape of ["dot", "square"]) {
      const rule = new RegExp(`\\.runner-dot\\[data-shape="${shape}"\\][^{]*\\{([^}]*)\\}`).exec(forced)?.[1];
      expect(rule).toMatch(/forced-color-adjust:\s*none;/);
      expect(rule).toMatch(/background:\s*CanvasText;/);
    }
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
