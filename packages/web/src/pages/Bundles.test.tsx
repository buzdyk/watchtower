import { act, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, bundleSkills, type BundleFile, type BundleVersion } from "@watchtower/contract";
import { bundle, bundleSummary, bundleVersion, run, runnerState, watch } from "../test/fixtures.ts";
import { changes, fakeClient, setupUser, view, type View } from "../test/render.tsx";

const main = (v: View) => within(v.getByRole("main"));

// The bundle wt with versions 1 and 2. Version 1 has the skill with another text, a script that is not executable,
// and a file that version 2 removed.
const v2 = bundleVersion();
const v1 = bundleVersion({
  id: "bv1",
  number: 1,
  note: "Seed",
  createdAt: "2026-11-12T10:00:00.000Z",
  files: [
    { path: "docs/agents/old.md", content: "Old\n", executable: false },
    { path: "docs/skills/grill-pr/SKILL.md", content: "# Grill\n\nRead the whole diff.\n", executable: false },
    { path: "scripts/prose-lint", content: "#!/bin/sh\necho lint\n", executable: false },
  ],
});
const versions: Record<number, BundleVersion> = { 1: v1, 2: v2 };
const summaries = () => [bundleSummary(), bundleSummary({ id: "bv1", number: 1, note: "Seed", createdAt: v1.createdAt })];
const wt = (overrides: Parameters<typeof fakeClient>[0] = {}) =>
  fakeClient({
    bundles: async () => [bundle()],
    bundleVersions: async () => summaries(),
    bundleVersion: async (name, number) => {
      if (name === "wt" && versions[number]) return versions[number];
      throw new ApiRequestError(404, { error: "bundle version not found" });
    },
    ...overrides,
  });

// The editor of wt, loaded.
async function editor(v: View) {
  return main(v).findByRole("list", { name: "Files" });
}
const fileButton = (v: View, path: string) => main(v).getByRole("button", { name: path });
const save = (v: View) => main(v).getByRole("button", { name: "Save" });

afterEach(() => vi.restoreAllMocks());

describe("the bundle fixture", () => {
  it("has the count of the files and the skills of its current version", () => {
    const paths = bundleVersion().files.map((f) => f.path);
    expect(bundle().files).toBe(paths.length);
    expect(bundle().skills).toEqual(bundleSkills(paths));
  });
});

describe("bundles page", () => {
  it("shows a card for each bundle with its current number, date, note, file count, teams and skills", async () => {
    const v = view(
      wt({ bundles: async () => [bundle({ name: "light", current: null, files: 0, skills: [], teams: [] }), bundle({ files: 3, skills: ["adr", "grill-pr"], teams: ["NS", "WT"] })] }),
      "/wt/settings/bundles",
    );
    const list = await main(v).findByRole("list", { name: "Bundles" });
    const cards = within(list).getAllByRole("article");
    expect(cards.map((c) => within(c).getByRole("heading", { level: 2 }).textContent)).toEqual(["light", "wt"]);
    expect(cards[0]).toHaveAccessibleName("light");
    expect(cards[0]).toHaveTextContent(/^lightNo version yetNo teamView/);
    expect(cards[1]).toHaveTextContent(/^wtv2.*3 filesTeams: NS, WTSkills: adr, grill-prShorter grill/);
    // Each name of a skill is its own element, so that a line breaks only between two names.
    const skills = cards[1]!.querySelector(".bundle-skills")!;
    expect([...skills.querySelectorAll(".bundle-skill")].map((s) => s.textContent)).toEqual(["adr", "grill-pr"]);
    expect(within(cards[1]!).getByRole("time")).toHaveAttribute("dateTime", v2.createdAt);
  });

  it("each card has View, Edit and Diff; Diff only when the bundle has a version before the current one", async () => {
    const v = view(
      wt({
        bundles: async () => [
          bundle({ name: "light", current: null, files: 0, skills: [], teams: [] }),
          bundle({ name: "one", current: bundleSummary({ id: "o1", bundle: "one", number: 1 }), files: 1, skills: [], teams: [] }),
          bundle(),
        ],
      }),
      "/wt/settings/bundles",
    );
    const list = await main(v).findByRole("list", { name: "Bundles" });
    const links = (name: string) =>
      within(within(list).getByRole("article", { name })).getAllByRole("link").map((l) => [l.textContent, l.getAttribute("href")]);
    expect(links("light")).toEqual([
      ["View", "/wt/settings/bundles/light"],
      ["Edit", "/wt/settings/bundles/light/edit"],
    ]);
    expect(links("one")).toEqual([
      ["View", "/wt/settings/bundles/one/versions/1"],
      ["Edit", "/wt/settings/bundles/one/edit"],
    ]);
    expect(links("wt")).toEqual([
      ["View", "/wt/settings/bundles/wt/versions/2"],
      ["Edit", "/wt/settings/bundles/wt/edit"],
      ["Diff", "/wt/settings/bundles/wt/diff?from=1&to=2"],
    ]);
    expect(within(within(list).getByRole("article", { name: "wt" })).getByRole("link", { name: "Edit" })).toHaveClass("primary");
    expect(within(list).getByRole("article", { name: "one" })).toHaveTextContent("1 file");
    expect(within(list).getByRole("article", { name: "one" })).toHaveTextContent("No skill");
  });

  it("sets the bundle of a team in one table with a row for each team; the card only shows the teams", async () => {
    const v = view(wt(), "/wt/settings/bundles");
    const table = await main(v).findByRole("table", { name: "Teams" });
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Team", "Bundle"]);
    await waitFor(() => expect(within(table).getAllByRole("rowheader").map((h) => h.textContent)).toEqual(["WT"]));
    expect(within(table).getByRole("form", { name: "Bundle of team WT" })).toBeInTheDocument();
    const card = within(main(v).getByRole("list", { name: "Bundles" })).getByRole("article", { name: "wt" });
    expect(within(card).queryByRole("combobox")).not.toBeInTheDocument();
    expect(within(card).queryByRole("form")).not.toBeInTheDocument();
  });

  it("is the Bundles tab of the settings; the Runner tab links the runner settings", async () => {
    const v = view(wt(), "/wt/settings/bundles");
    expect(await main(v).findByRole("heading", { level: 1, name: "Settings" })).toBeInTheDocument();
    const tabs = within(main(v).getByRole("navigation", { name: "Settings" })).getAllByRole("link");
    expect(tabs.map((t) => [t.textContent, t.getAttribute("href"), t.getAttribute("aria-current")])).toEqual([
      ["Runner", "/wt/settings", null],
      ["Bundles", "/wt/settings/bundles", "page"],
      ["Tokens", "/wt/settings/tokens", null],
    ]);
    // The main nav has no Bundles item: Settings is current on the pages of the bundles.
    const nav = v.getByRole("navigation", { name: "Main" });
    expect(within(nav).queryByRole("link", { name: "Bundles" })).toBeNull();
    expect(within(nav).getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
  });

  it("an old /bundles link goes to the same page under the settings, with its query", async () => {
    const v = view(wt(), "/bundles/wt/diff?from=1&to=2");
    // The query comes with the redirect: the diff page reads from and to from it.
    await main(v).findByRole("heading", { level: 1, name: "Diff of wt v1 and v2" });
    expect(within(v.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
  });

  it("a pick of a bundle for a team sends PUT /teams/:team/bundle, and the list shows the team on its new bundle", async ({ signal }) => {
    const user = setupUser(signal);
    const light = bundle({ name: "light", current: bundleSummary({ id: "l1", bundle: "light", number: 1 }), files: 1, skills: [], teams: [] });
    const setTeamBundle = vi.fn(async () => ({ ...light, teams: ["WT" as const] }));
    const v = view(wt({ bundles: async () => [light, bundle()], setTeamBundle }), "/wt/settings/bundles");
    const form = await main(v).findByRole("form", { name: "Bundle of team WT" });
    expect(within(form).getByRole("combobox", { name: "WT" })).toHaveValue("wt");
    expect(within(form).getByRole("button", { name: "Set" })).toBeDisabled();
    await user.selectOptions(within(form).getByRole("combobox", { name: "WT" }), "light");
    await user.click(within(form).getByRole("button", { name: "Set" }));
    expect(setTeamBundle).toHaveBeenCalledWith("WT", { bundle: "light" });
    const rows = within(main(v).getByRole("list", { name: "Bundles" })).getAllByRole("article");
    await waitFor(() => expect(rows[0]).toHaveTextContent("Teams: WT"));
    expect(rows[1]).toHaveTextContent("No team");
    expect(within(form).getByRole("combobox", { name: "WT" })).toHaveValue("light");
  });

  it("a bundle with no version is disabled in the team picker, so no team moves to a bundle with no instructions", async () => {
    const v = view(wt({ bundles: async () => [bundle({ name: "light", current: null, files: 0, skills: [], teams: [] }), bundle()] }), "/wt/settings/bundles");
    const form = await main(v).findByRole("form", { name: "Bundle of team WT" });
    const light = within(form).getByRole("option", { name: "light (no version)" });
    expect(light).toBeDisabled();
    expect(within(form).getByRole("option", { name: "wt" })).toBeEnabled();
  });

  it("lists the teams of GET /runners, then each other team that a bundle has", async () => {
    const v = view(
      wt({ runners: async () => [runnerState("CD"), runnerState("WT")], bundles: async () => [bundle({ teams: ["WT", "AB"] })] }),
      "/wt/settings/bundles",
    );
    const teams = await main(v).findByRole("table", { name: "Teams" });
    await waitFor(() =>
      expect(within(teams).getAllByRole("form").map((f) => f.getAttribute("aria-label"))).toEqual([
        "Bundle of team CD",
        "Bundle of team WT",
        "Bundle of team AB",
      ]),
    );
    expect(main(v).queryByRole("form", { name: "Bundle of team NS" })).not.toBeInTheDocument();
    expect(main(v).queryByText(/^Could not load the teams/)).not.toBeInTheDocument();
  });

  it("says why the list has only WT and the teams of the bundles when the runners do not load", async () => {
    const v = view(
      wt({
        runners: async () => {
          throw new Error("down");
        },
      }),
      "/wt/settings/bundles",
    );
    expect(await main(v).findByText(/^Could not load the teams/)).toHaveTextContent(
      "Could not load the teams: the list has only WT and the teams of the bundles.",
    );
    const teams = main(v).getByRole("table", { name: "Teams" });
    expect(within(teams).getAllByRole("form").map((f) => f.getAttribute("aria-label"))).toEqual(["Bundle of team WT"]);
  });

  it("a team with no bundle shows No bundle in its picker", async () => {
    const v = view(wt({ runners: async () => [runnerState("NS"), runnerState("WT")] }), "/wt/settings/bundles");
    const form = await main(v).findByRole("form", { name: "Bundle of team NS" });
    expect(within(form).getByRole("combobox", { name: "NS" })).toHaveDisplayValue("No bundle");
  });

  it("a new bundle with a name and a source: POST /bundles, then version 1 with the files of the current version of the source", async ({ signal }) => {
    const user = setupUser(signal);
    const createBundle = vi.fn(async () => bundle({ name: "light", current: null, files: 0, skills: [], teams: [] }));
    const writeBundle = vi.fn(async () => bundleVersion({ bundle: "light", number: 1, note: "From wt v2" }));
    const v = view(wt({ createBundle, writeBundle }), "/wt/settings/bundles");
    const form = await main(v).findByRole("form", { name: "New bundle" });
    await user.type(within(form).getByRole("textbox", { name: "Name" }), "light");
    expect(within(form).getByRole("combobox", { name: "Files from" })).toHaveDisplayValue("wt v2");
    await user.click(within(form).getByRole("button", { name: "Create bundle" }));
    expect(createBundle).toHaveBeenCalledWith({ name: "light" });
    expect(writeBundle).toHaveBeenCalledWith("light", { base: null, note: "From wt v2", files: v2.files });
    await main(v).findByRole("heading", { level: 1, name: "light v1" });
  });

  it("a new bundle takes its files from a source that the list gets after the mount", async ({ signal }) => {
    const user = setupUser(signal);
    let loaded = false;
    const bundles = async () => (loaded ? [bundle()] : [bundle({ current: null, files: 0, skills: [] })]);
    const createBundle = vi.fn(async () => bundle({ name: "light", current: null, files: 0, skills: [], teams: [] }));
    const writeBundle = vi.fn(async () => bundleVersion({ bundle: "light", number: 1, note: "From wt v2" }));
    const v = view(wt({ bundles, createBundle, writeBundle }), "/wt/settings/bundles");
    const form = await main(v).findByRole("form", { name: "New bundle" });
    expect(within(form).getByRole("button", { name: "Create bundle" })).toBeDisabled();
    loaded = true;
    await act(async () => changes.change("bundles"));
    await waitFor(() => expect(within(form).getByRole("combobox", { name: "Files from" })).toHaveDisplayValue("wt v2"));
    await user.type(within(form).getByRole("textbox", { name: "Name" }), "light");
    await user.click(within(form).getByRole("button", { name: "Create bundle" }));
    expect(createBundle).toHaveBeenCalledWith({ name: "light" });
    expect(writeBundle).toHaveBeenCalledWith("light", { base: null, note: "From wt v2", files: v2.files });
    await main(v).findByRole("heading", { level: 1, name: "light v1" });
  });

  it("a new bundle whose write of version 1 failed: a second Create gets 409 for the bundle with no version, and writes version 1", async ({ signal }) => {
    const user = setupUser(signal);
    let made = false;
    const createBundle = vi.fn(async () => {
      if (made) throw new ApiRequestError(409, { error: "bundle light exists" });
      made = true;
      return bundle({ name: "light", current: null, files: 0, skills: [], teams: [] });
    });
    const writeBundle = vi
      .fn()
      .mockRejectedValueOnce(new ApiRequestError(500, { error: "internal error" }))
      .mockResolvedValueOnce(bundleVersion({ bundle: "light", number: 1, note: "From wt v2" }));
    const bundleVersions = async (name: string) => (name === "light" ? [] : summaries());
    const v = view(wt({ createBundle, writeBundle, bundleVersions }), "/wt/settings/bundles");
    const form = await main(v).findByRole("form", { name: "New bundle" });
    await user.type(within(form).getByRole("textbox", { name: "Name" }), "light");
    await user.click(within(form).getByRole("button", { name: "Create bundle" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("The bundle light exists, but could not write its version 1");
    await user.click(within(form).getByRole("button", { name: "Create bundle" }));
    await main(v).findByRole("heading", { level: 1, name: "light v1" });
    expect(createBundle).toHaveBeenCalledTimes(2);
    expect(writeBundle).toHaveBeenCalledTimes(2);
    expect(writeBundle).toHaveBeenNthCalledWith(2, "light", { base: null, note: "From wt v2", files: v2.files });
  });

  it("a new bundle with a name that exists shows the 409 on the form with the focus on the name, and writes no version", async ({ signal }) => {
    const user = setupUser(signal);
    const createBundle = vi.fn(async () => {
      throw new ApiRequestError(409, { error: "bundle wt exists" });
    });
    const writeBundle = vi.fn();
    const v = view(wt({ createBundle, writeBundle }), "/wt/settings/bundles");
    const form = await main(v).findByRole("form", { name: "New bundle" });
    await user.type(within(form).getByRole("textbox", { name: "Name" }), "wt");
    await user.click(within(form).getByRole("button", { name: "Create bundle" }));
    const name = within(form).getByRole("textbox", { name: "Name" });
    await waitFor(() => expect(name).toHaveAccessibleDescription("A bundle with the name wt exists."));
    expect(name).toHaveAttribute("aria-invalid", "true");
    await waitFor(() => expect(name).toHaveFocus());
    expect(writeBundle).not.toHaveBeenCalled();
  });

  it("a new bundle with a name that is not valid shows the error on the form and sends nothing", async ({ signal }) => {
    const user = setupUser(signal);
    const createBundle = vi.fn();
    const v = view(wt({ createBundle }), "/wt/settings/bundles");
    const form = await main(v).findByRole("form", { name: "New bundle" });
    await user.type(within(form).getByRole("textbox", { name: "Name" }), "Light Bundle");
    await user.click(within(form).getByRole("button", { name: "Create bundle" }));
    expect(within(form).getByRole("textbox", { name: "Name" })).toHaveAccessibleDescription(/lower-case words/);
    expect(within(form).getByRole("textbox", { name: "Name" })).toHaveFocus();
    expect(createBundle).not.toHaveBeenCalled();
  });
});

// The title Settings is above the tabs, as on the list, so that the tabs do not move between the list and a page of one
// bundle. The h1 of the page is the name of the bundle, so the title is not a heading.
function expectSettingsTitle(v: View) {
  const tabs = main(v).getByRole("navigation", { name: "Settings" });
  const title = main(v).getByText("Settings", { selector: "p" });
  expect(title).toHaveClass("settings-title");
  // The title is only for the eye: the nav of the tabs has the same name, so a screen reader does not read it twice.
  expect(title).toHaveAttribute("aria-hidden", "true");
  expect(title.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(main(v).getAllByRole("heading", { level: 1 })).toHaveLength(1);
}

describe("a bundle", () => {
  it("/wt/settings/bundles/:name goes to the current version", async () => {
    const v = view(wt(), "/wt/settings/bundles/wt");
    await main(v).findByRole("heading", { level: 1, name: "wt v2" });
  });

  it.each([
    ["/wt/settings/bundles/wt/versions/2", "wt v2"],
    ["/wt/settings/bundles/wt/diff?from=1&to=2", "Diff of wt v1 and v2"],
    ["/wt/settings/bundles/wt/diff", "Diff of wt"],
    ["/wt/settings/bundles/wt/edit", "Edit wt"],
  ])("%s has the title Settings above the settings tabs with Bundles current, and a link back to the list", async (path, title) => {
    const v = view(wt(), path);
    await main(v).findByRole("heading", { level: 1, name: title });
    expectSettingsTitle(v);
    const tabs = within(main(v).getByRole("navigation", { name: "Settings" }));
    expect(tabs.getByRole("link", { name: "Bundles" })).toHaveAttribute("aria-current", "page");
    expect(main(v).getByRole("link", { name: "All bundles" })).toHaveAttribute("href", "/wt/settings/bundles");
  });

  it("the page of a bundle with no version has the title Settings above the settings tabs, and a link back to the list", async () => {
    const v = view(wt({ bundleVersions: async () => [] }), "/wt/settings/bundles/wt");
    await main(v).findByText("No version yet.");
    expectSettingsTitle(v);
    expect(within(main(v).getByRole("navigation", { name: "Settings" })).getByRole("link", { name: "Bundles" })).toHaveAttribute("aria-current", "page");
    expect(main(v).getByRole("link", { name: "All bundles" })).toHaveAttribute("href", "/wt/settings/bundles");
  });

  it("All bundles goes back to the list", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(wt(), "/wt/settings/bundles/wt/versions/2");
    await user.click(await main(v).findByRole("link", { name: "All bundles" }));
    expect(await main(v).findByRole("list", { name: "Bundles" })).toBeInTheDocument();
  });

  it("/wt/settings/bundles/:name of a bundle with no version says so, with a link to the editor", async () => {
    const v = view(wt({ bundleVersions: async () => [] }), "/wt/settings/bundles/wt");
    await main(v).findByText("No version yet.");
    expect(main(v).getByRole("link", { name: "Write version 1" })).toHaveAttribute("href", "/wt/settings/bundles/wt/edit");
  });
});

describe("a version page", () => {
  it("lists the paths of the version; a click shows the raw text of the file, and an executable mark on a script", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(wt(), "/wt/settings/bundles/wt/versions/2");
    const files = await main(v).findByRole("list", { name: "Files" });
    expect(within(files).getAllByRole("link").map((l) => l.textContent)).toEqual(["docs/skills/grill-pr/SKILL.md", "scripts/prose-lint"]);
    expect(within(within(files).getAllByRole("listitem")[1]!).getByText("executable")).toBeInTheDocument();
    expect(within(within(files).getAllByRole("listitem")[0]!).queryByText("executable")).not.toBeInTheDocument();
    await user.click(within(files).getByRole("link", { name: "scripts/prose-lint" }));
    const file = await main(v).findByRole("region", { name: /^scripts\/prose-lint/ });
    expect(within(file).getByRole("heading", { level: 3 })).toHaveTextContent("scripts/prose-lintexecutable");
    expect(file.querySelector("pre")!.textContent).toBe("#!/bin/sh\necho lint\n");
    expect(within(files).getByRole("link", { name: "scripts/prose-lint" })).toHaveAttribute("aria-current", "true");
  });

  it("lists the versions with their note and date, newest first, and marks this one", async () => {
    const v = view(wt(), "/wt/settings/bundles/wt/versions/1");
    const list = await main(v).findByRole("list", { name: "Versions" });
    const items = within(list).getAllByRole("listitem");
    expect(items.map((i) => i.textContent)).toEqual([expect.stringMatching(/^v2.*Shorter grill$/), expect.stringMatching(/^v1.*Seed$/)]);
    expect(within(items[1]!).getByRole("link", { name: "v1" })).toHaveAttribute("aria-current", "page");
    expect(within(items[0]!).getByRole("link", { name: "v2" })).toHaveAttribute("href", "/wt/settings/bundles/wt/versions/2");
    expect(within(items[0]!).getByRole("time")).toHaveAttribute("dateTime", v2.createdAt);
  });

  it("has Edit as the primary action, before Diff", async () => {
    const v = view(wt(), "/wt/settings/bundles/wt/versions/2");
    const edit = await main(v).findByRole("link", { name: "Edit" });
    expect(edit).toHaveAttribute("href", "/wt/settings/bundles/wt/edit");
    expect(edit).toHaveClass("primary");
    expect(within(edit.parentElement!).getAllByRole("link").map((l) => l.textContent)).toEqual(["Edit", "Diff from v1"]);
  });

  it("links the diff from the version before it; version 1 has none", async () => {
    const v = view(wt(), "/wt/settings/bundles/wt/versions/2");
    expect(await main(v).findByRole("link", { name: "Diff from v1" })).toHaveAttribute("href", "/wt/settings/bundles/wt/diff?from=1&to=2");
    expect(main(v).getByText("current")).toBeInTheDocument();
    expect(main(v).queryByRole("link", { name: "Restore" })).not.toBeInTheDocument();
    const first = view(wt(), "/wt/settings/bundles/wt/versions/1");
    await within(first.getByRole("main")).findByRole("list", { name: "Files" });
    expect(within(first.getByRole("main")).queryByRole("link", { name: /^Diff from/ })).not.toBeInTheDocument();
  });

  it("a version that does not exist shows the 404", async () => {
    const v = view(wt(), "/wt/settings/bundles/wt/versions/9");
    expect(await main(v).findByRole("alert")).toHaveTextContent("Could not load: bundle version not found");
  });
});

describe("the editor", () => {
  it("keeps a change, an add, a remove and a flip of executable in the page, and one Save sends them all with the note and base = the current number", async ({
    signal,
  }) => {
    const user = setupUser(signal);
    const writeBundle = vi.fn(async (_name: string, input: { note: string; files: BundleFile[] }) =>
      bundleVersion({ id: "bv3", number: 3, note: input.note, files: input.files }),
    );
    const v = view(wt({ writeBundle }), "/wt/settings/bundles/wt/edit");
    await editor(v);
    expect(main(v).getByText("Based on v2")).toBeInTheDocument();
    // Change the skill.
    await user.click(fileButton(v, "docs/skills/grill-pr/SKILL.md"));
    const content = main(v).getByRole("textbox", { name: "Content" });
    await user.clear(content);
    await user.type(content, "# Grill{Enter}");
    // Flip the script.
    await user.click(fileButton(v, "scripts/prose-lint"));
    await user.click(main(v).getByRole("checkbox", { name: "Executable" }));
    // Add a file.
    await user.click(main(v).getByRole("button", { name: "Add file" }));
    await user.type(main(v).getByRole("textbox", { name: "Path" }), "docs/agents/new.md");
    await user.type(main(v).getByRole("textbox", { name: "Content" }), "New");
    // Remove the skill.
    await user.click(fileButton(v, "docs/skills/grill-pr/SKILL.md"));
    await user.click(main(v).getByRole("button", { name: "Remove file" }));
    expect(writeBundle).not.toHaveBeenCalled();
    const changes = main(v).getByRole("list", { name: "Changes" });
    expect(within(changes).getAllByRole("listitem").map((i) => i.textContent)).toEqual([
      "addeddocs/agents/new.md",
      "removeddocs/skills/grill-pr/SKILL.md",
      "changedscripts/prose-lint",
    ]);
    await user.type(main(v).getByRole("textbox", { name: "Note" }), "New agent doc");
    await user.click(save(v));
    expect(writeBundle).toHaveBeenCalledTimes(1);
    expect(writeBundle).toHaveBeenCalledWith("wt", {
      base: 2,
      note: "New agent doc",
      files: [
        { path: "scripts/prose-lint", content: "#!/bin/sh\necho lint\n", executable: false },
        { path: "docs/agents/new.md", content: "New", executable: false },
      ],
    });
  });

  it("asks for a pick while no file is open, puts the file list and the open file in the two children of the editor, and the note and Save in the save form", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(wt(), "/wt/settings/bundles/wt/edit");
    const files = await editor(v);
    expect(main(v).getByText("Pick a file to edit it, or add a file.")).toBeInTheDocument();
    await user.click(fileButton(v, "scripts/prose-lint"));
    const content = main(v).getByRole("textbox", { name: "Content" });
    expect(content).toHaveValue("#!/bin/sh\necho lint\n");
    const columns = files.closest(".bundle-editor")!.children;
    expect(columns[0]).toContainElement(files);
    expect(columns[1]).toContainElement(content);
    const bar = main(v).getByRole("form", { name: "Save the version" });
    expect(bar).toHaveClass("bundle-save-bar");
    expect(within(bar).getByRole("textbox", { name: "Note" })).toBeInTheDocument();
    expect(within(bar).getByRole("button", { name: "Save" })).toBeInTheDocument();
  });

  // The width of the screen: a wide screen matches the media query of the two columns of the editor, the same query
  // as in styles.css.
  const screen = (wide: boolean) => {
    const real = window.matchMedia;
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ ...real(query), matches: wide && query === "(min-width: 900px)" }));
  };

  it.for([
    ["a narrow screen", false, 1],
    ["a wide screen", true, 0],
  ] as const)("a pick of a file on %s scrolls the page to the open file only when the editor has one column", async ([, wide, count], { signal }) => {
    const user = setupUser(signal);
    screen(wide);
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
    const v = view(wt(), "/wt/settings/bundles/wt/edit");
    await editor(v);
    await user.click(fileButton(v, "scripts/prose-lint"));
    expect(scrolled).toHaveBeenCalledTimes(count);
    if (count) {
      expect(scrolled.mock.contexts[0]).toHaveClass("bundle-editor-main");
      expect(scrolled.mock.contexts[0]).toContainElement(main(v).getByRole("textbox", { name: "Path" }));
    }
  });

  it("Add file puts the focus on the path of the new file, and Remove file puts it on Add file", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(wt(), "/wt/settings/bundles/wt/edit");
    await editor(v);
    await user.click(main(v).getByRole("button", { name: "Add file" }));
    expect(main(v).getByRole("textbox", { name: "Path" })).toHaveFocus();
    await user.click(fileButton(v, "scripts/prose-lint"));
    await user.click(main(v).getByRole("button", { name: "Remove file" }));
    expect(main(v).queryByRole("textbox", { name: "Path" })).not.toBeInTheDocument();
    expect(main(v).getByRole("button", { name: "Add file" })).toHaveFocus();
  });

  it("Save is disabled with no change from the base, also after an edit that goes back, or a change of the note only", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(wt(), "/wt/settings/bundles/wt/edit");
    await editor(v);
    expect(save(v)).toBeDisabled();
    expect(main(v).getByText("No change from v2.")).toBeInTheDocument();
    await user.click(fileButton(v, "scripts/prose-lint"));
    const executable = main(v).getByRole("checkbox", { name: "Executable" });
    await user.click(executable);
    expect(save(v)).toBeEnabled();
    await user.click(executable);
    expect(save(v)).toBeDisabled();
    await user.type(main(v).getByRole("textbox", { name: "Note" }), "Only a note");
    expect(save(v)).toBeDisabled();
  });

  it("Save that gets 201 opens the new version", async ({ signal }) => {
    const user = setupUser(signal);
    const v3 = bundleVersion({ id: "bv3", number: 3, note: "Flip" });
    const writeBundle = vi.fn(async () => v3);
    const bundleVersion3 = async (_name: string, number: number) => (number === 3 ? v3 : versions[number]!);
    const v = view(wt({ writeBundle, bundleVersion: bundleVersion3 }), "/wt/settings/bundles/wt/edit");
    await editor(v);
    await user.click(fileButton(v, "scripts/prose-lint"));
    await user.click(main(v).getByRole("checkbox", { name: "Executable" }));
    await user.click(save(v));
    await main(v).findByRole("heading", { level: 1, name: "wt v3" });
  });

  it("while Save is in flight, the file fields and Add file are disabled, so no edit is lost", async ({ signal }) => {
    const user = setupUser(signal);
    const v3 = bundleVersion({ id: "bv3", number: 3, note: "Flip" });
    let resolve!: (v: BundleVersion) => void;
    const writeBundle = vi.fn(() => new Promise<BundleVersion>((r) => (resolve = r)));
    const bundleVersion3 = async (_name: string, number: number) => (number === 3 ? v3 : versions[number]!);
    const v = view(wt({ writeBundle, bundleVersion: bundleVersion3 }), "/wt/settings/bundles/wt/edit");
    await editor(v);
    await user.click(fileButton(v, "scripts/prose-lint"));
    await user.click(main(v).getByRole("checkbox", { name: "Executable" }));
    await user.click(save(v));
    expect(writeBundle).toHaveBeenCalledTimes(1);
    expect(main(v).getByRole("textbox", { name: "Content" })).toBeDisabled();
    expect(main(v).getByRole("textbox", { name: "Path" })).toBeDisabled();
    expect(main(v).getByRole("checkbox", { name: "Executable" })).toBeDisabled();
    expect(main(v).getByRole("button", { name: "Remove file" })).toBeDisabled();
    expect(main(v).getByRole("button", { name: "Add file" })).toBeDisabled();
    resolve(v3);
    await main(v).findByRole("heading", { level: 1, name: "wt v3" });
  });

  it("Save that gets 409 for base says which version is now current, keeps the edits, and links the diff from the base to it in a new tab", async ({ signal }) => {
    const user = setupUser(signal);
    let current = 2;
    const writeBundle = vi.fn(async () => {
      current = 3;
      throw new ApiRequestError(409, { error: "the current version of bundle wt is 3" });
    });
    const bundleVersions = async () => [bundleSummary({ id: "bv3", number: current }), ...summaries()].slice(current === 3 ? 0 : 1);
    const v = view(wt({ writeBundle, bundleVersions }), "/wt/settings/bundles/wt/edit");
    await editor(v);
    await user.click(fileButton(v, "scripts/prose-lint"));
    await user.click(main(v).getByRole("checkbox", { name: "Executable" }));
    await user.click(save(v));
    const alert = await main(v).findByRole("alert");
    expect(alert).toHaveTextContent("Version 3 is now the current version of wt. Your edits are kept.");
    const link = within(alert).getByRole("link", { name: "See the diff from v2 to v3" });
    expect(link).toHaveAttribute("href", "/wt/settings/bundles/wt/diff?from=2&to=3");
    expect(link).toHaveAttribute("target", "_blank");
    expect(main(v).getByRole("checkbox", { name: "Executable" })).not.toBeChecked();
    expect(main(v).getByRole("heading", { level: 1 })).toHaveTextContent("Edit wt");
    // The link opens in a new tab, so it gets no leave prompt and the edits stay.
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await user.click(link);
    expect(confirm).not.toHaveBeenCalled();
    expect(main(v).getByRole("checkbox", { name: "Executable" })).not.toBeChecked();
    expect(main(v).getByRole("heading", { level: 1 })).toHaveTextContent("Edit wt");
  });

  // v3 changes the text of the skill and adds a doc. The user flipped the script before the 409.
  const v3 = bundleVersion({
    id: "bv3",
    number: 3,
    note: "Docs",
    files: [
      { path: "docs/skills/grill-pr/SKILL.md", content: "# Grill\n\nRead the diff twice.\n", executable: false },
      { path: "scripts/prose-lint", content: "#!/bin/sh\necho lint\n", executable: true },
      { path: "docs/agents/v3.md", content: "From v3\n", executable: false },
    ],
  });
  const conflictClient = (writeBundle: (name: string, input: { base: number | null; note: string; files: BundleFile[] }) => Promise<BundleVersion>) => {
    let current = 2;
    return {
      bump: () => (current = 3),
      client: wt({
        writeBundle,
        bundleVersions: async () => (current === 3 ? [bundleSummary({ id: "bv3", number: 3 }), ...summaries()] : summaries()),
        bundleVersion: async (name, number) => {
          if (name === "wt" && number === 3 && current === 3) return v3;
          if (name === "wt" && versions[number]) return versions[number];
          throw new ApiRequestError(404, { error: "bundle version not found" });
        },
      }),
    };
  };

  it("after a 409, Move the base to vN takes the files of vN that the user did not change, keeps the edits, and the next Save sends base = N", async ({
    signal,
  }) => {
    const user = setupUser(signal);
    let calls = 0;
    const writeBundle = vi.fn(async (_name: string, input: { base: number | null; note: string; files: BundleFile[] }) => {
      if (calls++ === 0) {
        bump();
        throw new ApiRequestError(409, { error: "the current version of bundle wt is 3" });
      }
      return bundleVersion({ id: "bv4", number: 4, note: input.note, files: input.files });
    });
    const { client, bump } = conflictClient(writeBundle);
    const v = view(client, "/wt/settings/bundles/wt/edit");
    await editor(v);
    await user.click(fileButton(v, "scripts/prose-lint"));
    await user.click(main(v).getByRole("checkbox", { name: "Executable" }));
    await user.click(save(v));
    const alert = await main(v).findByRole("alert");
    await user.click(within(alert).getByRole("button", { name: "Move the base to v3" }));
    expect(await main(v).findByRole("status")).toHaveTextContent(
      "The base is now v3. Your edits are kept, and the files that you did not change are the files of v3.",
    );
    expect(main(v).queryByRole("alert")).not.toBeInTheDocument();
    expect(main(v).getByText("Based on v3")).toBeInTheDocument();
    // The edit stays: the script is still not executable, and the Changes list is from v3.
    expect(main(v).getByRole("checkbox", { name: "Executable" })).not.toBeChecked();
    const changes = main(v).getByRole("list", { name: "Changes" });
    expect(within(changes).getAllByRole("listitem").map((i) => i.textContent)).toEqual(["changedscripts/prose-lint"]);
    await user.click(save(v));
    expect(writeBundle).toHaveBeenCalledTimes(2);
    expect(writeBundle).toHaveBeenLastCalledWith("wt", {
      base: 3,
      note: "",
      files: [
        { path: "docs/skills/grill-pr/SKILL.md", content: "# Grill\n\nRead the diff twice.\n", executable: false },
        { path: "scripts/prose-lint", content: "#!/bin/sh\necho lint\n", executable: false },
        { path: "docs/agents/v3.md", content: "From v3\n", executable: false },
      ],
    });
    // The editor has a heading too: wait for the heading of the new version, not for any heading.
    await main(v).findByRole("heading", { level: 1, name: "wt v4" });
  });

  it("Move the base names each file that the user and vN both changed, and keeps the text of the user in it", async ({ signal }) => {
    const user = setupUser(signal);
    const writeBundle = vi.fn(async () => {
      bump();
      throw new ApiRequestError(409, { error: "the current version of bundle wt is 3" });
    });
    const { client, bump } = conflictClient(writeBundle);
    const v = view(client, "/wt/settings/bundles/wt/edit");
    await editor(v);
    await user.click(fileButton(v, "docs/skills/grill-pr/SKILL.md"));
    const content = main(v).getByRole("textbox", { name: "Content" });
    await user.clear(content);
    await user.type(content, "Mine");
    await user.click(save(v));
    await user.click(within(await main(v).findByRole("alert")).getByRole("button", { name: "Move the base to v3" }));
    expect(await main(v).findByRole("status")).toHaveTextContent(
      "v3 also changed these files, and your edits replace its changes: docs/skills/grill-pr/SKILL.md.",
    );
    expect(main(v).getByRole("textbox", { name: "Content" })).toHaveValue("Mine");
    expect(fileButton(v, "docs/agents/v3.md")).toBeInTheDocument();
  });

  it("Move the base that cannot read the current version shows the error, and keeps the base and the edits", async ({ signal }) => {
    const user = setupUser(signal);
    const writeBundle = vi.fn(async () => {
      bump();
      throw new ApiRequestError(409, { error: "the current version of bundle wt is 3" });
    });
    const { client, bump } = conflictClient(writeBundle);
    const v = view(client, "/wt/settings/bundles/wt/edit");
    await editor(v);
    await user.click(fileButton(v, "scripts/prose-lint"));
    await user.click(main(v).getByRole("checkbox", { name: "Executable" }));
    await user.click(save(v));
    const alert = await main(v).findByRole("alert");
    client.bundles.version.mockRejectedValue(new Error("network"));
    await user.click(within(alert).getByRole("button", { name: "Move the base to v3" }));
    await waitFor(() => expect(main(v).getAllByRole("alert").map((a) => a.textContent)).toContain("Could not move the base: network"));
    expect(main(v).getByText("Based on v2")).toBeInTheDocument();
    expect(main(v).getByRole("checkbox", { name: "Executable" })).not.toBeChecked();
  });

  it.for([
    [
      400,
      { error: "validation failed", issues: [{ path: "files", message: "two files of one path, or a file at the path of a directory: docs" }] },
      "files: two files of one path, or a file at the path of a directory: docs",
    ],
    [413, { error: "the file docs/big.md has 2000000 bytes; the limit is 1048576" }, "the file docs/big.md has 2000000 bytes; the limit is 1048576"],
  ] as const)("Save that gets %i shows the error and keeps the edits", async ([status, body, error], { signal }) => {
    const user = setupUser(signal);
    const writeBundle = vi.fn(async () => {
      throw new ApiRequestError(status, { ...body, issues: "issues" in body ? [...body.issues] : undefined });
    });
    const v = view(wt({ writeBundle }), "/wt/settings/bundles/wt/edit");
    await editor(v);
    await user.click(fileButton(v, "scripts/prose-lint"));
    await user.click(main(v).getByRole("checkbox", { name: "Executable" }));
    await user.click(save(v));
    expect(await main(v).findByRole("alert")).toHaveTextContent(`Could not save: ${error}`);
    expect(main(v).getByRole("checkbox", { name: "Executable" })).not.toBeChecked();
    expect(save(v)).toBeEnabled();
  });

  it.for<[string, string, string | RegExp]>([
    ["an empty path", "", "The path is empty."],
    ["a path with ..", "docs/../etc", /no "\.\."/],
    ["a leading /", "/docs/a.md", /no "\.\.", "\." or empty part/],
    ["a duplicate", "scripts/prose-lint", "Another file has this path."],
    ["a file at the path of a directory", "docs", "This path is a directory of another file."],
  ])("marks %s and disables Save", async ([, path, message], { signal }) => {
    const user = setupUser(signal);
    const v = view(wt(), "/wt/settings/bundles/wt/edit");
    await editor(v);
    await user.click(main(v).getByRole("button", { name: "Add file" }));
    const input = main(v).getByRole("textbox", { name: "Path" });
    if (path) await user.type(input, path);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription(message);
    expect(within(main(v).getByRole("list", { name: "Files" })).getAllByText("Path not valid").length).toBeGreaterThan(0);
    expect(save(v)).toBeDisabled();
  });

  it("Restore on an old version opens the editor with the files of that version and the note Restore of vN", async ({ signal }) => {
    const user = setupUser(signal);
    const writeBundle = vi.fn(async () => bundleVersion({ id: "bv3", number: 3 }));
    const v = view(wt({ writeBundle }), "/wt/settings/bundles/wt/versions/1");
    await user.click(await main(v).findByRole("link", { name: "Restore" }));
    await editor(v);
    expect(main(v).getByRole("textbox", { name: "Note" })).toHaveValue("Restore of v1");
    expect(within(main(v).getByRole("list", { name: "Files" })).getAllByRole("button").map((b) => b.textContent)).toEqual(
      v1.files.map((f) => f.path),
    );
    await user.click(save(v));
    expect(writeBundle).toHaveBeenCalledWith("wt", { base: 2, note: "Restore of v1", files: v1.files });
  });

  it("asks before a link takes the page away from unsaved edits, and stays when the user cancels", async ({ signal }) => {
    const user = setupUser(signal);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const v = view(wt(), "/wt/settings/bundles/wt/edit");
    await editor(v);
    const nav = v.getByRole("navigation", { name: "Main" });
    // No edit yet: no prompt.
    await user.click(within(nav).getByRole("link", { name: "Settings" }));
    expect(confirm).not.toHaveBeenCalled();
    await main(v).findByRole("heading", { level: 1, name: "Settings" });
    await user.click(within(main(v).getByRole("navigation", { name: "Settings" })).getByRole("link", { name: "Bundles" }));
    const list = await main(v).findByRole("list", { name: "Bundles" });
    await user.click(within(within(list).getByRole("article", { name: "wt" })).getByRole("link", { name: "Edit" }));
    await editor(v);
    await user.click(fileButton(v, "scripts/prose-lint"));
    await user.click(main(v).getByRole("checkbox", { name: "Executable" }));
    await user.click(within(nav).getByRole("link", { name: "Settings" }));
    expect(confirm).toHaveBeenCalledWith("Leave the page? Your edits are not saved.");
    expect(main(v).getByRole("heading", { level: 1 })).toHaveTextContent("Edit wt");
    // A close of the tab asks too.
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
  });

  it("a restore with no edit does not ask before a link leaves the page", async ({ signal }) => {
    const user = setupUser(signal);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const v = view(wt(), "/wt/settings/bundles/wt/edit?restore=1");
    await editor(v);
    expect(main(v).getByRole("textbox", { name: "Note" })).toHaveValue("Restore of v1");
    await user.click(within(v.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Settings" }));
    expect(confirm).not.toHaveBeenCalled();
    await main(v).findByRole("heading", { level: 1, name: "Settings" });
  });

  it("a confirm of the prompt leaves the page", async ({ signal }) => {
    const user = setupUser(signal);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const v = view(wt(), "/wt/settings/bundles/wt/edit");
    await editor(v);
    await user.click(fileButton(v, "scripts/prose-lint"));
    await user.click(main(v).getByRole("checkbox", { name: "Executable" }));
    await user.click(within(v.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Settings" }));
    expect(confirm).toHaveBeenCalledWith("Leave the page? Your edits are not saved.");
    await main(v).findByRole("heading", { level: 1, name: "Settings" });
  });
});

describe("the diff of two versions", () => {
  it("shows each file added, removed or changed, with the line diff and the change of executable; a file with no change does not show", async () => {
    const extra = { path: "docs/agents/same.md", content: "Same\n", executable: false };
    versions[1] = { ...v1, files: [...v1.files, extra] };
    versions[2] = { ...v2, files: [...v2.files, extra, { path: "docs/new.md", content: "New\n", executable: false }] };
    try {
      const v = view(wt(), "/wt/settings/bundles/wt/diff?from=1&to=2");
      await main(v).findByRole("heading", { level: 1, name: "Diff of wt v1 and v2" });
      const list = await main(v).findByRole("list", { name: "Changed files" });
      const files = within(list).getAllByRole("article");
      expect(files.map((f) => f.getAttribute("aria-labelledby") && within(f).getByRole("heading").textContent)).toEqual([
        "docs/agents/old.md",
        "docs/new.md",
        "docs/skills/grill-pr/SKILL.md",
        "scripts/prose-lint",
      ]);
      const [removed, added, changed, flipped] = files as [HTMLElement, HTMLElement, HTMLElement, HTMLElement];
      expect(within(removed).getByText("removed")).toBeInTheDocument();
      expect(removed.querySelector("del")).toHaveTextContent("- Old");
      expect(within(added).getByText("added")).toBeInTheDocument();
      expect(added.querySelector("ins")).toHaveTextContent("+ New");
      expect(within(changed).getByText("changed")).toBeInTheDocument();
      expect([...changed.querySelector("pre")!.children].map((l) => [l.tagName, l.textContent])).toEqual([
        ["SPAN", "  # Grill"],
        ["SPAN", "  "],
        ["DEL", "- Read the whole diff."],
        ["INS", "+ Read the diff."],
      ]);
      expect(within(flipped).getByText("executable: no → yes")).toBeInTheDocument();
      expect(flipped.querySelector("pre")).toBeNull();
    } finally {
      versions[1] = v1;
      versions[2] = v2;
    }
  });

  it("shows the removed newline at the end of a file for two versions that differ only in it", async () => {
    // Version 1 is version 2 with the newline at the end of its first file.
    const [first, ...rest] = v2.files;
    versions[1] = { ...v2, id: "bv1", number: 1, files: [{ ...first!, content: `${first!.content.replace(/\n$/, "")}\n` }, ...rest] };
    versions[2] = { ...v2, files: [{ ...first!, content: first!.content.replace(/\n$/, "") }, ...rest] };
    try {
      const v = view(wt(), "/wt/settings/bundles/wt/diff?from=1&to=2");
      const list = await main(v).findByRole("list", { name: "Changed files" });
      const [file] = within(list).getAllByRole("article") as [HTMLElement];
      expect(within(list).getAllByRole("article")).toHaveLength(1);
      expect(within(file).getByText("changed")).toBeInTheDocument();
      expect(within(file).getByText("newline at end: yes → no")).toBeInTheDocument();
    } finally {
      versions[1] = v1;
      versions[2] = v2;
    }
  });

  it("says so when no file changed", async () => {
    const v = view(wt(), "/wt/settings/bundles/wt/diff?from=2&to=2");
    expect(await main(v).findByText("No file changed.")).toBeInTheDocument();
  });

  it("asks for two numbers when a param is missing", async () => {
    const v = view(wt(), "/wt/settings/bundles/wt/diff?from=1");
    expect(await main(v).findByRole("alert")).toHaveTextContent("Give two version numbers");
  });
});

describe("the bundle version on the run card of the watch page", () => {
  const withRuns = (...runs: ReturnType<typeof run>[]) => ({
    ...watch(),
    messageWaits: false,
    answerWaits: false,
    latestRunUnstarted: false,
    draftWaitRunId: null,
    issueStatus: null as string | null,
    suggestions: [],
    searches: [],
    usage: null,
    runs,
  });

  it("shows name vN with a link to the version for a run with a bundle version, and no bundle for a run with none", async ({ signal }) => {
    const user = setupUser(signal);
    const loaded = run({ id: "r2", kind: "dev", status: "done", bundleVersionId: "bv2", bundleVersion: { bundle: "wt", number: 2 } });
    const none = run({ id: "r1", kind: "scoping", status: "done" });
    const v = view(fakeClient({ getWatch: async () => withRuns(none, loaded) }), "/watches/w1");
    await user.click(await v.findByRole("tab", { name: /^Runs/ }));
    const list = await v.findByRole("list", { name: "Runs" });
    const card = within(list).getByRole("article", { name: "WT-12 dev" });
    expect(within(card).getByRole("link", { name: "wt v2" })).toHaveAttribute("href", "/wt/settings/bundles/wt/versions/2");
    expect(within(card).getByText(/^Bundle/)).toHaveTextContent("Bundle wt v2");
    const other = within(list).getByRole("article", { name: "WT-12 scoping" });
    expect(within(other).queryByText(/^Bundle/)).not.toBeInTheDocument();
    expect(within(other).queryByRole("link", { name: /v\d+$/ })).not.toBeInTheDocument();
  });

  it("shows the settings version of the turn with a link to it, and no settings for a run with none", async ({ signal }) => {
    const user = setupUser(signal);
    const loaded = run({ id: "r2", kind: "dev", status: "done", settingsVersionId: "sv3", settingsVersion: { team: "WT", number: 3 } });
    const none = run({ id: "r1", kind: "scoping", status: "done" });
    const v = view(fakeClient({ getWatch: async () => withRuns(none, loaded) }), "/watches/w1");
    await user.click(await v.findByRole("tab", { name: /^Runs/ }));
    const list = await v.findByRole("list", { name: "Runs" });
    const card = within(list).getByRole("article", { name: "WT-12 dev" });
    expect(within(card).getByRole("link", { name: "WT v3" })).toHaveAttribute("href", "/wt/settings/versions/3");
    expect(within(card).getByText(/^Settings/)).toHaveTextContent("Settings WT v3");
    const other = within(list).getByRole("article", { name: "WT-12 scoping" });
    expect(within(other).queryByText(/^Settings/)).not.toBeInTheDocument();
  });
});

