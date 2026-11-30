import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, ApiTimeoutError, DEFAULT_TEAM_SETTINGS, defaultTeamSettings, type RunnerState, SettingsVersion, type UnmatchedPaths, UnreadableBodyError } from "@watchtower/contract";
import { runnerState, settingsVersion } from "../test/fixtures.ts";
import { LAST_TEAM_KEY } from "../team.tsx";
import { changes, fakeClient, setupUser, teamRowsOf, view, viewAt, type View } from "../test/render.tsx";

const main = (v: View) => within(v.getByRole("main"));

// Vitest gives an empty string for a CSS import, so the test reads the file. jsdom has no layout.
const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

// The settings of WT with versions 1 and 2. Version 2 changed autoMerge from never to rules.
const v2 = settingsVersion();
const v1 = settingsVersion({ id: "sv1", number: 1, note: "Seed", createdAt: "2026-11-13T10:00:00.000Z", settings: DEFAULT_TEAM_SETTINGS });
const byNumber: Record<number, SettingsVersion> = { 1: v1, 2: v2 };
const wt = (overrides: Parameters<typeof fakeClient>[0] = {}) =>
  fakeClient({
    settings: async () => v2,
    settingsVersions: async () => [v2, v1],
    settingsVersion: async (team, number) => {
      if (team === "WT" && byNumber[number]) return byNumber[number];
      throw new ApiRequestError(404, { error: "settings version not found" });
    },
    ...overrides,
  });

// The form of the team, loaded.
const form = (v: View, team = "WT") => main(v).findByRole("form", { name: `Settings of team ${team}` });
const save = (v: View) => main(v).getByRole("button", { name: "Save" });
// The status of the save bar, not a status of a field.
const saveStatus = async (v: View, team = "WT") => within((await form(v, team)).querySelector<HTMLElement>(".settings-save")!).findByRole("status");

afterEach(() => vi.restoreAllMocks());

describe("settings page", () => {
  it("/settings goes to the settings of WT", async () => {
    const v = view(wt(), "/settings");
    expect(await main(v).findByRole("heading", { level: 1, name: "Settings" })).toBeInTheDocument();
    expect(await form(v)).toBeInTheDocument();
    // The runner settings are the first tab of the settings, the bundles the second.
    const tabs = within(main(v).getByRole("navigation", { name: "Settings" })).getAllByRole("link");
    expect(tabs.map((t) => [t.textContent, t.getAttribute("href"), t.getAttribute("aria-current")])).toEqual([
      ["Runner", "/wt/settings", "page"],
      ["Bundles", "/wt/settings/bundles", null],
      ["Tokens", "/wt/settings/tokens", null],
    ]);
  });

  it("the nav has a Settings item in the minor group", () => {
    const v = view(wt(), "/");
    const nav = v.getByRole("navigation", { name: "Main" });
    const link = within(nav).getByRole("link", { name: "Settings" });
    expect(link).toHaveAttribute("href", "/wt/settings");
    expect(link.closest(".nav-minor")).not.toBeNull();
  });

  it("shows the settings of the team of the context, with no team picker", async () => {
    const ns = settingsVersion({ team: "NS", number: 1 });
    const client = wt({
      runners: async () => [runnerState("WT"), runnerState("NS")],
      settings: async (team) => (team === "NS" ? ns : v2),
      settingsVersions: async (team) => (team === "NS" ? [ns] : [v2, v1]),
    });
    const v = view(client, "/ns/settings");
    expect(await form(v, "NS")).toBeInTheDocument();
    expect(main(v).queryByRole("form", { name: "Settings of team WT" })).not.toBeInTheDocument();
    expect(main(v).queryByRole("combobox", { name: "Team" })).not.toBeInTheDocument();
    expect(client.settings.current).toHaveBeenCalledWith("NS");
    expect(client.settings.current).not.toHaveBeenCalledWith("WT");
    expect(client.settings.versions).not.toHaveBeenCalledWith("WT");
  });

  it("the form has a group with a heading for Merge, Flow, Review, Capacity, Release checks, Models and Linear, each with its fields", async () => {
    const v = view(wt(), "/settings/WT");
    const f = within(await form(v));
    const groups = f.getAllByRole("group");
    expect(f.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Merge", "Flow", "Review", "Capacity", "Release checks", "Models", "Linear"]);
    const labels = (g: HTMLElement) => [...g.querySelectorAll<HTMLInputElement>("select, textarea, input")].map((c) => c.labels?.[0]?.textContent);
    expect(groups.map((g) => g.querySelector("legend")?.textContent)).toEqual(["Merge", "Flow", "Review", "Capacity", "Release checks", "Models", "Linear"]);
    expect(labels(groups[6]!)).toEqual(["Linear team", "Linear project"]);
    expect(groups.slice(0, 5).map(labels)).toEqual([
      ["Merge main", "Auto merge", "Merge hold paths"],
      ["Handoff after dev", "Dev after scoping"],
      ["Full review paths", "Test paths", "Output proof threshold", "Light review threshold", "Skim size limit", "Max handoff rounds"],
      ["Max runs", "Max open PRs"],
      ["Check run writes"],
    ]);
    // Models: a table with a model and an effort for each run kind of the runner.
    const table = within(groups[5]!).getByRole("table");
    expect(within(table).getAllByRole("rowheader").map((h) => h.textContent)).toEqual(["scoping", "dev", "handoff", "merge", "answer", "chat", "check"]);
    expect(within(table).getByRole("textbox", { name: "Model of dev runs" })).toHaveValue("");
    expect(within(table).getByRole("combobox", { name: "Effort of dev runs" })).toHaveValue("");
  });

  // A phone gives the model field 9rem, so the table fits a 390px screen.
  it("the model field is 9rem wide at least, and 12rem only from 768px", () => {
    const outside = css.replace(/@media[^{]*\{(?:[^{}]*\{[^}]*\})*\s*\}/g, "");
    expect(/\.settings-models input\s*\{([^}]*)\}/.exec(outside)?.[1]).toMatch(/min-width:\s*9rem;/);
    expect(css).toMatch(/@media \(min-width: 768px\)\s*\{\s*\.settings-models input\s*\{\s*min-width:\s*12rem;\s*\}\s*\}/);
  });

  it("Edit and Save of the run models sends an entry only for a kind with a model or an effort; its hint tells what it does", async ({ signal }) => {
    const user = setupUser(signal);
    const runModels = { dev: { model: "claude-opus-5-5", effort: "high" as const }, chat: { model: null, effort: "low" as const } };
    const settings = { ...v2.settings, runModels };
    const writeSettings = vi.fn(async () => settingsVersion({ id: "sv3", number: 3, note: "", settings }));
    const v = view(wt({ writeSettings }), "/settings/WT");
    const el = await form(v);
    const f = within(el);
    const bar = el.querySelector<HTMLElement>(".settings-save")!;
    expect(f.getByRole("table")).toHaveAccessibleDescription(expect.stringContaining("A change applies to the next turn."));
    expect(within(f.getByRole("combobox", { name: "Effort of dev runs" })).getAllByRole("option").map((o) => [o.getAttribute("value"), o.textContent])).toEqual([
      ["", "Default"],
      ["low", "Low"],
      ["medium", "Medium"],
      ["high", "High"],
      ["xhigh", "Extra high"],
      ["max", "Max"],
    ]);
    await user.type(f.getByRole("textbox", { name: "Model of dev runs" }), "  claude-opus-5-5 ");
    await user.selectOptions(f.getByRole("combobox", { name: "Effort of dev runs" }), "high");
    await user.selectOptions(f.getByRole("combobox", { name: "Effort of chat runs" }), "low");
    // A model with only spaces is the default: no entry.
    await user.type(f.getByRole("textbox", { name: "Model of scoping runs" }), "   ");
    expect(bar).toHaveTextContent("1 key changed: Run models");
    await user.click(save(v));
    expect(writeSettings).toHaveBeenCalledWith("WT", { base: 2, note: "", settings });
    const rows = within(main(v).getByRole("list", { name: "Versions" })).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Changed: Run models");
  });

  it("the form loads the run models of the version, and a clear of a kind drops its entry", async ({ signal }) => {
    const user = setupUser(signal);
    // jsonb gives the shorter key first, so the store gives dev before scoping: another order than the order of the
    // form, which makes scoping before dev.
    const stored = { dev: { effort: "high" as const, model: "claude-haiku-5-5" }, scoping: { effort: "max" as const, model: "claude-sonnet-5-5" } };
    const current = settingsVersion({ ...v2, settings: { ...v2.settings, runModels: stored } });
    const writeSettings = vi.fn(async () => settingsVersion({ id: "sv3", number: 3 }));
    const v = view(wt({ settings: async () => current, writeSettings }), "/settings/WT");
    const el = await form(v);
    const f = within(el);
    expect(f.getByRole("textbox", { name: "Model of scoping runs" })).toHaveValue("claude-sonnet-5-5");
    expect(f.getByRole("combobox", { name: "Effort of scoping runs" })).toHaveValue("max");
    // The compare does not count the order of the kinds: no change.
    expect(el.querySelector(".settings-save")).toHaveTextContent("No change");
    await user.clear(f.getByRole("textbox", { name: "Model of scoping runs" }));
    await user.selectOptions(f.getByRole("combobox", { name: "Effort of scoping runs" }), "");
    await user.click(save(v));
    expect(writeSettings).toHaveBeenCalledWith("WT", { base: 2, note: "", settings: { ...v2.settings, runModels: { dev: stored.dev } } });
  });

  it("the selects show words for the choices; each hint has the hint class, under the control; the number fields are narrow", async () => {
    const v = view(wt(), "/settings/WT");
    const f = within(await form(v));
    const options = (name: string) => within(f.getByRole("combobox", { name })).getAllByRole("option").map((o) => [o.getAttribute("value"), o.textContent]);
    expect(options("Merge main")).toEqual([
      ["never", "Never"],
      ["conflicts", "When the merge has conflicts"],
      ["always", "On each new commit of the base"],
    ]);
    expect(options("Auto merge")).toEqual([
      ["never", "Never"],
      ["rules", "By the merge rule"],
    ]);
    expect(options("Check run writes")).toEqual([
      ["off", "Off: a check run only reads"],
      ["on", "On: a check run writes to the test PR"],
    ]);
    for (const name of ["Handoff after dev", "Dev after scoping"])
      expect(options(name)).toEqual([
        ["auto", "Automatic"],
        ["manual", "Manual"],
      ]);
    const maxRuns = f.getByRole("textbox", { name: "Max runs" });
    const hint = document.getElementById(maxRuns.getAttribute("aria-describedby")!)!;
    expect(hint).toHaveClass("field-hint");
    expect(maxRuns.compareDocumentPosition(hint) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const name of ["Max runs", "Max open PRs", "Output proof threshold", "Light review threshold", "Skim size limit", "Max handoff rounds"])
      expect(f.getByRole("textbox", { name }), name).toHaveClass("field-narrow");
    expect(f.getByRole("textbox", { name: "Merge hold paths" })).not.toHaveClass("field-narrow");
  });

  it("the save bar has the note and Save, and shows the count and the labels of the changed keys", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(wt(), "/settings/WT");
    const el = await form(v);
    const f = within(el);
    const bar = el.querySelector<HTMLElement>(".settings-save")!;
    expect(within(bar).getByRole("button", { name: "Save" })).toBeInTheDocument();
    expect(within(bar).getByRole("textbox", { name: "Note" })).toBeInTheDocument();
    expect(bar).toHaveTextContent("No change");
    await user.selectOptions(f.getByRole("combobox", { name: "Auto merge" }), "never");
    expect(bar).toHaveTextContent("1 key changed: Auto merge");
    const maxRuns = f.getByRole("textbox", { name: "Max runs" });
    await user.clear(maxRuns);
    // A field with an error is a change.
    expect(bar).toHaveTextContent("2 keys changed: Auto merge, Max runs");
    await user.type(maxRuns, "5");
    expect(bar).toHaveTextContent("1 key changed: Auto merge");
    // A blank line in a list of globs is not a change: the list has the same globs.
    await user.type(f.getByRole("textbox", { name: "Merge hold paths" }), "{Enter}");
    expect(bar).toHaveTextContent("1 key changed: Auto merge");
    await user.selectOptions(f.getByRole("combobox", { name: "Auto merge" }), "rules");
    expect(bar).toHaveTextContent("No change");
  });

  it("a team with a version: the form shows its values, and the list shows each version with number, note and date", async () => {
    const v = view(wt(), "/settings/WT");
    const f = within(await form(v));
    expect(f.getByRole("combobox", { name: "Auto merge" })).toHaveValue("rules");
    expect(f.getByRole("combobox", { name: "Merge main" })).toHaveValue("conflicts");
    expect(f.getByRole("textbox", { name: "Merge hold paths" })).toHaveValue(DEFAULT_TEAM_SETTINGS.mergeHoldPaths.join("\n"));
    expect(f.getByRole("textbox", { name: "Full review paths" })).toHaveValue(DEFAULT_TEAM_SETTINGS.fullReviewPaths.join("\n"));
    expect(f.getByRole("textbox", { name: "Test paths" })).toHaveValue(DEFAULT_TEAM_SETTINGS.testPaths.join("\n"));
    expect(f.getByRole("textbox", { name: "Max runs" })).toHaveValue("5");
    expect(f.getByRole("combobox", { name: "Check run writes" })).toHaveValue("off");
    expect(main(v).queryByText("default")).not.toBeInTheDocument();
    const list = await main(v).findByRole("list", { name: "Versions" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByRole("link", { name: "v2" })).toHaveAttribute("href", "/wt/settings/versions/2");
    expect(rows[0]).toHaveTextContent("Merge by the rules");
    expect(rows[0]).toHaveTextContent("Changed: Auto merge");
    expect(within(rows[0]!).getByRole("time")).toHaveAttribute("dateTime", v2.createdAt);
    expect(within(rows[1]!).getByRole("link", { name: "v1" })).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent("Seed");
    expect(rows[1]).toHaveTextContent("First version");
    expect(within(rows[1]!).getByRole("time")).toHaveAttribute("dateTime", v1.createdAt);
  });

  it("a team with no version (404): the form shows the defaults marked default, and Save writes version 1 with base null", async ({ signal }) => {
    const user = setupUser(signal);
    const writeSettings = vi.fn(async (_team: string, input: { note: string; settings: SettingsVersion["settings"] }) =>
      settingsVersion({ team: "NS", number: 1, note: input.note, settings: input.settings }),
    );
    const v = view(fakeClient({ writeSettings, runners: async () => [runnerState("NS")] }), "/settings/NS");
    const f = within(await form(v, "NS"));
    expect(main(v).getByText("default")).toHaveClass("badge");
    expect(main(v).getByText("No version yet. The form shows the default settings.")).toBeInTheDocument();
    expect(f.getByRole("combobox", { name: "Auto merge" })).toHaveValue(DEFAULT_TEAM_SETTINGS.autoMerge);
    expect(f.getByRole("textbox", { name: "Max runs" })).toHaveValue(String(DEFAULT_TEAM_SETTINGS.maxRuns));
    // The defaults of NS: the CI and devcontainer hold paths, and no full review path (WT-1070).
    expect(f.getByRole("textbox", { name: "Merge hold paths" })).toHaveValue(".github/**\n.devcontainer/**");
    expect(f.getByRole("textbox", { name: "Full review paths" })).toHaveValue("");
    expect(save(v)).toBeEnabled();
    // The save bar does not say "No change" while Save writes version 1.
    const bar = main(v).getByRole("form", { name: "Settings of team NS" }).querySelector<HTMLElement>(".settings-save")!;
    expect(bar).toHaveTextContent("No version yet: Save writes version 1 with each key");
    expect(bar).not.toHaveTextContent("No change");
    // An edit does not hide it: Save still writes each key.
    await user.selectOptions(f.getByRole("combobox", { name: "Auto merge" }), "rules");
    expect(bar).toHaveTextContent("No version yet: Save writes version 1 with each key. 1 key changed: Auto merge");
    await user.selectOptions(f.getByRole("combobox", { name: "Auto merge" }), DEFAULT_TEAM_SETTINGS.autoMerge);
    await user.click(save(v));
    expect(writeSettings).toHaveBeenCalledWith("NS", { base: null, note: "", settings: defaultTeamSettings("NS") });
  });

  it("WT with no version (404): the form shows the WT defaults, with the WT hold paths and full review paths (WT-1070)", async () => {
    const v = view(fakeClient({ runners: async () => [runnerState("WT")] }), "/settings/WT");
    const f = within(await form(v));
    expect(main(v).getByText("No version yet. The form shows the default settings.")).toBeInTheDocument();
    expect(f.getByRole("textbox", { name: "Merge hold paths" })).toHaveValue(DEFAULT_TEAM_SETTINGS.mergeHoldPaths.join("\n"));
    expect(f.getByRole("textbox", { name: "Full review paths" })).toHaveValue(DEFAULT_TEAM_SETTINGS.fullReviewPaths.join("\n"));
  });

  it("Save is disabled while the form has no change from the current version", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(wt(), "/settings/WT");
    const f = within(await form(v));
    expect(save(v)).toBeDisabled();
    await user.selectOptions(f.getByRole("combobox", { name: "Auto merge" }), "never");
    expect(save(v)).toBeEnabled();
    await user.selectOptions(f.getByRole("combobox", { name: "Auto merge" }), "rules");
    expect(save(v)).toBeDisabled();
  });

  it("Edit and Save sends one POST with base the current number, the note and all seventeen keys; on 201 the page shows the new version as current", async ({ signal }) => {
    const user = setupUser(signal);
    const v3 = settingsVersion({ id: "sv3", number: 3, note: "Fewer runs", settings: { ...v2.settings, maxRuns: 3, releaseCheckWrites: true } });
    const writeSettings = vi.fn(async () => v3);
    const v = view(wt({ writeSettings }), "/settings/WT");
    const f = within(await form(v));
    await user.clear(f.getByRole("textbox", { name: "Max runs" }));
    await user.type(f.getByRole("textbox", { name: "Max runs" }), "3");
    await user.selectOptions(f.getByRole("combobox", { name: "Check run writes" }), "on");
    await user.type(f.getByRole("textbox", { name: "Note" }), "Fewer runs");
    await user.click(save(v));
    expect(writeSettings).toHaveBeenCalledTimes(1);
    expect(writeSettings).toHaveBeenCalledWith("WT", { base: 2, note: "Fewer runs", settings: { ...v2.settings, maxRuns: 3, releaseCheckWrites: true } });
    expect(Object.keys((writeSettings.mock.calls[0] as unknown[])[1] as object)).toEqual(["base", "note", "settings"]);
    expect(Object.keys(((writeSettings.mock.calls[0] as unknown[])[1] as { settings: object }).settings)).toHaveLength(17);
    expect(await saveStatus(v)).toHaveTextContent("Saved version 3.");
    const current = main(v).getByRole("region", { name: "Current settings" });
    expect(within(current).getByText("current")).toHaveClass("badge");
    expect(within(current).getByRole("link", { name: "v3" })).toHaveAttribute("href", "/wt/settings/versions/3");
    expect(f.getByRole("textbox", { name: "Note" })).toHaveValue("");
    expect(save(v)).toBeDisabled();
    const rows = within(main(v).getByRole("list", { name: "Versions" })).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent(/^v3current/);
    expect(rows[0]).toHaveTextContent("Changed: Max runs, Check run writes");
  });

  // max_open_prs: empty is no limit, and a value under 1 is an error.
  it("Max open PRs: an empty field saves no limit, and 0 gives an error", async ({ signal }) => {
    const user = setupUser(signal);
    const writeSettings = vi.fn(async () => settingsVersion({ id: "sv3", number: 3, note: "No limit", settings: { ...v2.settings, maxOpenPrs: null } }));
    const v = view(wt({ writeSettings }), "/settings/WT");
    const f = within(await form(v));
    const field = f.getByRole("textbox", { name: "Max open PRs" });
    expect(field).toHaveValue(String(v2.settings.maxOpenPrs));
    await user.clear(field);
    await user.type(field, "0");
    await user.type(f.getByRole("textbox", { name: "Note" }), "No limit");
    await user.click(save(v));
    expect(writeSettings).not.toHaveBeenCalled();
    expect(await f.findByText("Give a whole number of 1 or more, or leave it empty.")).toBeInTheDocument();
    await user.clear(field);
    await user.click(save(v));
    expect(writeSettings).toHaveBeenCalledWith("WT", { base: 2, note: "No limit", settings: { ...v2.settings, maxOpenPrs: null } });
  });

  // linear_project: an empty field saves null, the whole team, and a project is saved trimmed.
  it("Linear project: the field of the Linear group saves the trimmed project, and an empty field saves the whole team", async ({ signal }) => {
    const user = setupUser(signal);
    const writeSettings = vi.fn(async () => settingsVersion({ id: "sv3", number: 3, settings: { ...v2.settings, linearProject: "nest-scout-5f0c1a2b3c4d" } }));
    const v = view(wt({ writeSettings }), "/settings/WT");
    const f = within(await form(v));
    const field = f.getByRole("textbox", { name: "Linear project" });
    expect(field).toHaveValue("");
    expect(field).toHaveAttribute("placeholder", "whole team");
    await user.type(field, " nest-scout-5f0c1a2b3c4d ");
    await user.click(save(v));
    expect(writeSettings).toHaveBeenCalledWith("WT", { base: 2, note: "", settings: { ...v2.settings, linearProject: "nest-scout-5f0c1a2b3c4d" } });
    await waitFor(() => expect(field).toHaveValue("nest-scout-5f0c1a2b3c4d"));
    await user.clear(field);
    await user.click(save(v));
    expect(writeSettings).toHaveBeenLastCalledWith("WT", { base: 3, note: "", settings: { ...v2.settings, linearProject: null } });
  });

  // linear_team (WT-1076): an empty field saves null, the Linear team of the team key. The placeholder is the team key.
  it("Linear team: the field saves the Linear team key, an empty field saves null, and a key that is not a team key gives an error", async ({ signal }) => {
    const user = setupUser(signal);
    const writeSettings = vi.fn(async () => settingsVersion({ id: "sv3", number: 3, settings: { ...v2.settings, linearTeam: "DEV" } }));
    const v = view(wt({ writeSettings }), "/settings/WT");
    const f = within(await form(v));
    const field = f.getByRole("textbox", { name: "Linear team" });
    expect(field).toHaveValue("");
    expect(field).toHaveAttribute("placeholder", "WT");
    await user.type(field, "dev");
    await user.click(save(v));
    expect(writeSettings).not.toHaveBeenCalled();
    expect(field).toHaveAccessibleDescription(expect.stringContaining("Give a team key"));
    await user.clear(field);
    await user.type(field, " DEV ");
    await user.click(save(v));
    expect(writeSettings).toHaveBeenCalledWith("WT", { base: 2, note: "", settings: { ...v2.settings, linearTeam: "DEV" } });
    await waitFor(() => expect(field).toHaveValue("DEV"));
    await user.clear(field);
    await user.click(save(v));
    expect(writeSettings).toHaveBeenLastCalledWith("WT", { base: 3, note: "", settings: { ...v2.settings, linearTeam: null } });
  });

  it("a new version from another writer: the form tells that it is now the current version and links it", async () => {
    const v3 = settingsVersion({ id: "sv3", number: 3, note: "Other tab", settings: { ...v2.settings, mergeMain: "always" } });
    let list = [v2, v1];
    const v = view(wt({ settingsVersions: async () => list }), "/settings/WT");
    await form(v);
    const current = main(v).getByRole("region", { name: "Current settings" });
    await main(v).findByRole("list", { name: "Versions" });
    expect(current).not.toHaveTextContent("is now the current version");
    list = [v3, v2, v1];
    await act(async () => changes.change("team_settings_versions"));
    await waitFor(() => expect(current).toHaveTextContent("v3 is now the current version."));
    expect(within(current).getByRole("link", { name: "v3" })).toHaveAttribute("href", "/wt/settings/versions/3");
    expect(within(current).getByRole("link", { name: "v2" })).toBeInTheDocument();
  });

  it("the note of a new version is in a status region that is in the page before the note, so a screen reader reads it", async () => {
    const v3 = settingsVersion({ id: "sv3", number: 3, note: "Other tab", settings: { ...v2.settings, mergeMain: "always" } });
    let list = [v2, v1];
    const v = view(wt({ settingsVersions: async () => list }), "/settings/WT");
    await form(v);
    await main(v).findByRole("list", { name: "Versions" });
    // The status of the head of the form, not a status of a field.
    const status = within(main(v).getByRole("region", { name: "Current settings" }).querySelector<HTMLElement>(".card-meta")!).getByRole("status");
    expect(status).toBeEmptyDOMElement();
    list = [v3, v2, v1];
    await act(async () => changes.change("team_settings_versions"));
    await waitFor(() => expect(status).toHaveTextContent("v3 is now the current version."));
    expect(within(status).getByRole("link", { name: "v3" })).toHaveAttribute("href", "/wt/settings/versions/3");
  });

  it("a 409 for base names the current version and links it; the form takes its values and keeps the edits; the next Save has that base", async ({ signal }) => {
    const user = setupUser(signal);
    const v3 = settingsVersion({ id: "sv3", number: 3, note: "Other tab", settings: { ...v2.settings, mergeMain: "always" } });
    let current = v2;
    const writeSettings = vi.fn(async (): Promise<SettingsVersion> => {
      current = v3;
      throw new ApiRequestError(409, { error: "the current version of the settings of team WT is 3" });
    });
    const v = view(wt({ writeSettings, settings: async () => current }), "/settings/WT");
    const f = within(await form(v));
    await user.clear(f.getByRole("textbox", { name: "Max runs" }));
    await user.type(f.getByRole("textbox", { name: "Max runs" }), "8");
    await user.type(f.getByRole("textbox", { name: "Note" }), "More runs");
    await user.click(save(v));
    const alert = await main(v).findByRole("alert");
    expect(alert).toHaveTextContent("Version 3 is now the current version of WT. The form shows its values and keeps your changes.");
    expect(alert).not.toHaveTextContent("also changed");
    expect(within(alert).getByRole("link", { name: "See v3" })).toHaveAttribute("href", "/wt/settings/versions/3");
    // The other writer changed Merge main, and this form did not: the form takes its value.
    expect(f.getByRole("combobox", { name: "Merge main" })).toHaveValue("always");
    expect(f.getByRole("textbox", { name: "Max runs" })).toHaveValue("8");
    expect(f.getByRole("textbox", { name: "Note" })).toHaveValue("More runs");
    await user.click(save(v));
    expect(writeSettings).toHaveBeenLastCalledWith("WT", expect.objectContaining({ base: 3 }));
    const settings = (writeSettings.mock.lastCall as unknown as [string, { settings: SettingsVersion["settings"] }])[1].settings;
    expect(settings.mergeMain).toBe("always");
    expect(settings.maxRuns).toBe(8);
  });

  it("a 409 for base names each key that both versions changed to different values; the form keeps the value of the user", async ({ signal }) => {
    const user = setupUser(signal);
    const v3 = settingsVersion({ id: "sv3", number: 3, note: "Other tab", settings: { ...v2.settings, mergeMain: "always", maxRuns: 2 } });
    let current = v2;
    const writeSettings = vi.fn(async (): Promise<SettingsVersion> => {
      current = v3;
      throw new ApiRequestError(409, { error: "the current version of the settings of team WT is 3" });
    });
    const v = view(wt({ writeSettings, settings: async () => current }), "/settings/WT");
    const f = within(await form(v));
    await user.clear(f.getByRole("textbox", { name: "Max runs" }));
    await user.type(f.getByRole("textbox", { name: "Max runs" }), "8");
    await user.click(save(v));
    const alert = await main(v).findByRole("alert");
    expect(alert).toHaveTextContent("Version 3 also changed Max runs to a different value: the form keeps your value.");
    expect(alert).not.toHaveTextContent("Merge main");
    expect(f.getByRole("textbox", { name: "Max runs" })).toHaveValue("8");
    expect(f.getByRole("combobox", { name: "Merge main" })).toHaveValue("always");
  });

  it("a save whose response did not come, then a 409: the current version has the settings of the form, so the page tells that and shows no conflict", async ({ signal }) => {
    const user = setupUser(signal);
    let current = v2;
    const writeSettings = vi.fn(async (_team: string, input: { note: string; settings: SettingsVersion["settings"] }): Promise<SettingsVersion> => {
      // The api stores the first save, but its response does not come. The second save has the old base.
      if (current === v2) {
        current = settingsVersion({ id: "sv3", number: 3, note: input.note, settings: input.settings });
        throw new ApiTimeoutError(30_000);
      }
      throw new ApiRequestError(409, { error: "the current version of the settings of team WT is 3" });
    });
    const v = view(wt({ writeSettings, settings: async () => current }), "/settings/WT");
    const f = within(await form(v));
    await user.clear(f.getByRole("textbox", { name: "Max runs" }));
    await user.type(f.getByRole("textbox", { name: "Max runs" }), "8");
    await user.click(save(v));
    const alert = await main(v).findByRole("alert");
    expect(alert).toHaveTextContent(
      "The API did not answer in 30 s, so the page does not know if it saved the settings. Look in the Versions list before you save again.",
    );
    expect(alert).not.toHaveTextContent("Could not save");
    await user.click(save(v));
    expect(await saveStatus(v)).toHaveTextContent("Version 3 has your settings. It is now the current version of WT.");
    expect(main(v).queryByRole("alert")).not.toBeInTheDocument();
    expect(main(v).queryByText(/a new Save writes/)).not.toBeInTheDocument();
    const current3 = main(v).getByRole("region", { name: "Current settings" });
    expect(within(current3).getByRole("link", { name: "v3" })).toHaveAttribute("href", "/wt/settings/versions/3");
    expect(f.getByRole("textbox", { name: "Max runs" })).toHaveValue("8");
    expect(save(v)).toBeDisabled();
  });

  it("a 201 whose body the client cannot read tells that the API saved the settings, not that the save failed", async ({ signal }) => {
    const user = setupUser(signal);
    const writeSettings = vi.fn(async (): Promise<SettingsVersion> => {
      throw new UnreadableBodyError(201, new SyntaxError("Unexpected end of JSON input"));
    });
    const v = view(wt({ writeSettings }), "/settings/WT");
    const f = within(await form(v));
    await user.clear(f.getByRole("textbox", { name: "Max runs" }));
    await user.type(f.getByRole("textbox", { name: "Max runs" }), "8");
    await user.click(save(v));
    const alert = await main(v).findByRole("alert");
    expect(alert).toHaveTextContent(
      "The API answered 201: it saved the settings. The page cannot read the body of the answer: look in the Versions list for the new version.",
    );
    expect(alert).not.toHaveTextContent("Could not save");
  });

  it("a 2xx whose body does not agree with the schema tells that the API saved the settings, not that the save failed", async ({ signal }) => {
    const user = setupUser(signal);
    const parsed = SettingsVersion.safeParse({ number: "x" });
    const writeSettings = vi.fn(async (): Promise<SettingsVersion> => {
      throw parsed.error;
    });
    const v = view(wt({ writeSettings }), "/settings/WT");
    const f = within(await form(v));
    await user.clear(f.getByRole("textbox", { name: "Max runs" }));
    await user.type(f.getByRole("textbox", { name: "Max runs" }), "8");
    await user.click(save(v));
    const alert = await main(v).findByRole("alert");
    expect(alert).toHaveTextContent(
      "The API saved the settings. The page cannot read the body of the answer: look in the Versions list for the new version.",
    );
    expect(alert.textContent).not.toMatch(/^Could not save/);
  });

  it("a 400 shows the error at its key, gives focus to its field and keeps the edits", async ({ signal }) => {
    const user = setupUser(signal);
    const writeSettings = vi.fn(async (): Promise<SettingsVersion> => {
      throw new ApiRequestError(400, {
        error: "validation failed",
        issues: [{ path: "settings.skimMaxLines", message: "Too big: expected number to be <=2147483647" }],
      });
    });
    const v = view(wt({ writeSettings }), "/settings/WT");
    const f = within(await form(v));
    await user.type(f.getByRole("textbox", { name: "Skim size limit" }), "42");
    await user.click(save(v));
    const field = f.getByRole("textbox", { name: "Skim size limit" });
    await waitFor(() => expect(field).toHaveAttribute("aria-invalid", "true"));
    expect(field).toHaveAccessibleDescription(expect.stringContaining("Too big: expected number to be <=2147483647"));
    expect(field).toHaveValue("5042");
    await waitFor(() => expect(field).toHaveFocus());
    expect(f.getByRole("textbox", { name: "Max runs" })).not.toHaveAttribute("aria-invalid");
    expect(main(v).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("a 400 with only field errors gives focus to the first field with an error in the form", async ({ signal }) => {
    const user = setupUser(signal);
    const writeSettings = vi.fn(async (): Promise<SettingsVersion> => {
      throw new ApiRequestError(400, {
        error: "validation failed",
        issues: [
          { path: "settings.releaseCheckWrites", message: "Invalid input" },
          { path: "settings.maxRuns", message: "Too big" },
        ],
      });
    });
    const v = view(wt({ writeSettings }), "/settings/WT");
    const f = within(await form(v));
    await user.selectOptions(f.getByRole("combobox", { name: "Check run writes" }), "on");
    await user.click(save(v));
    await waitFor(() => expect(f.getByRole("textbox", { name: "Max runs" })).toHaveFocus());
  });

  it("a 400 for a dropped default hold path shows its message under the hold paths; the hint of WT tells the check", async ({ signal }) => {
    const user = setupUser(signal);
    const message = "With auto merge rules, the list keeps the default hold paths of WT. Add: docs/adrs/**.";
    const writeSettings = vi.fn(async (): Promise<SettingsVersion> => {
      throw new ApiRequestError(400, { error: "validation failed", issues: [{ path: "settings.mergeHoldPaths", message }] });
    });
    const v = view(wt({ writeSettings }), "/settings/WT");
    const f = within(await form(v));
    const globs = f.getByRole("textbox", { name: "Merge hold paths" });
    expect(globs).toHaveAccessibleDescription(expect.stringContaining("With auto merge rules, the list keeps each default hold path of WT"));
    await user.clear(globs);
    await user.type(globs, ".github/**");
    await user.click(save(v));
    await waitFor(() => expect(globs).toHaveAttribute("aria-invalid", "true"));
    expect(globs).toHaveAccessibleDescription(expect.stringContaining(message));
    await waitFor(() => expect(globs).toHaveFocus());
    expect(main(v).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("the hold-paths error of a 400 clears when Auto merge changes", async ({ signal }) => {
    const user = setupUser(signal);
    const message = "With auto merge rules, the list keeps the default hold paths of WT. Add: docs/adrs/**.";
    const writeSettings = vi.fn(async (): Promise<SettingsVersion> => {
      throw new ApiRequestError(400, { error: "validation failed", issues: [{ path: "settings.mergeHoldPaths", message }] });
    });
    const v = view(wt({ writeSettings }), "/settings/WT");
    const f = within(await form(v));
    const globs = f.getByRole("textbox", { name: "Merge hold paths" });
    await user.clear(globs);
    await user.type(globs, ".github/**");
    await user.click(save(v));
    await waitFor(() => expect(globs).toHaveAttribute("aria-invalid", "true"));
    await user.selectOptions(f.getByRole("combobox", { name: "Auto merge" }), "never");
    expect(globs).not.toHaveAttribute("aria-invalid");
    expect(globs).not.toHaveAccessibleDescription(expect.stringContaining(message));
  });

  it("the hint of the merge hold paths of another team does not tell the check of WT", async () => {
    const v = view(wt({ settings: async () => ({ ...v2, team: "NS" }), settingsVersions: async () => [], runners: async () => [runnerState("NS")] }), "/settings/NS");
    const globs = within(await form(v, "NS")).getByRole("textbox", { name: "Merge hold paths" });
    expect(globs).not.toHaveAccessibleDescription(expect.stringContaining("default hold path"));
  });

  it("a hold glob that is not valid is marked, and Save is disabled", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(wt(), "/settings/WT");
    const f = within(await form(v));
    const globs = f.getByRole("textbox", { name: "Merge hold paths" });
    await user.type(globs, "\n/docs/{{a,b}");
    expect(globs).toHaveAttribute("aria-invalid", "true");
    // The new glob is the line after the default hold paths.
    const n = DEFAULT_TEAM_SETTINGS.mergeHoldPaths.length + 1;
    expect(globs).toHaveAccessibleDescription(expect.stringContaining(`Glob ${n} (/docs/{a,b}): a glob with **, * and ? only, in a path from the repo root.`));
    expect(save(v)).toBeDisabled();
  });

  it("Edit and Save of the full review paths sends the globs as a list; its hint tells what it does", async ({ signal }) => {
    const user = setupUser(signal);
    const settings = { ...v2.settings, fullReviewPaths: ["packages/runner/src/gate.ts", "packages/runner/src/*-tools.ts"] };
    const writeSettings = vi.fn(async () => settingsVersion({ id: "sv3", number: 3, note: "", settings }));
    const v = view(wt({ writeSettings }), "/settings/WT");
    const f = within(await form(v));
    const field = f.getByRole("textbox", { name: "Full review paths" });
    expect(field).toHaveAccessibleDescription(expect.stringContaining("gets full review when its branch changes a path of a glob"));
    await user.clear(field);
    await user.type(field, "packages/runner/src/gate.ts\n\npackages/runner/src/*-tools.ts\n");
    await user.click(save(v));
    expect(writeSettings).toHaveBeenCalledWith("WT", { base: 2, note: "", settings });
    const rows = within(main(v).getByRole("list", { name: "Versions" })).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Changed: Full review paths");
  });

  it("an empty list of full review paths is valid; a glob that is not valid is marked, and Save is disabled", async ({ signal }) => {
    const user = setupUser(signal);
    const writeSettings = vi.fn(async () => settingsVersion({ id: "sv3", number: 3, note: "", settings: { ...v2.settings, fullReviewPaths: [] } }));
    const v = view(wt({ writeSettings }), "/settings/WT");
    const field = within(await form(v)).getByRole("textbox", { name: "Full review paths" });
    await user.clear(field);
    await user.type(field, "a.ts\n./b.ts");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription(expect.stringContaining("Glob 2 (./b.ts): a glob with **, * and ? only, in a path from the repo root."));
    expect(save(v)).toBeDisabled();
    await user.clear(field);
    expect(field).not.toHaveAttribute("aria-invalid");
    await user.click(save(v));
    expect(writeSettings).toHaveBeenCalledWith("WT", { base: 2, note: "", settings: { ...v2.settings, fullReviewPaths: [] } });
  });

  it("Edit and Save of the test paths sends the globs as a list; its hint tells what it does, and a glob that is not valid disables Save (WT-916)", async ({ signal }) => {
    const user = setupUser(signal);
    const settings = { ...v2.settings, testPaths: ["**/test/**", "e2e/**"] };
    const writeSettings = vi.fn(async () => settingsVersion({ id: "sv3", number: 3, note: "", settings }));
    const v = view(wt({ writeSettings }), "/settings/WT");
    const f = within(await form(v));
    const field = f.getByRole("textbox", { name: "Test paths" });
    expect(field).toHaveAccessibleDescription(expect.stringContaining("the size rule does not count them"));
    await user.clear(field);
    await user.type(field, "{{a,b}");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(save(v)).toBeDisabled();
    await user.clear(field);
    await user.type(field, "**/test/**\n\ne2e/**\n");
    await user.click(save(v));
    expect(writeSettings).toHaveBeenCalledWith("WT", { base: 2, note: "", settings });
    const rows = within(main(v).getByRole("list", { name: "Versions" })).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Changed: Test paths");
  });

  it("Edit and Save of the thresholds sends them as numbers; the hint of each tells what it does", async ({ signal }) => {
    const user = setupUser(signal);
    const settings = { ...v2.settings, outputProofThreshold: 0.65, lightReviewThreshold: 0.9 };
    const writeSettings = vi.fn(async () => settingsVersion({ id: "sv3", number: 3, note: "", settings }));
    const v = view(wt({ writeSettings }), "/settings/WT");
    const f = within(await form(v));
    const output = f.getByRole("textbox", { name: "Output proof threshold" });
    const light = f.getByRole("textbox", { name: "Light review threshold" });
    expect(output).toHaveValue("0.8");
    expect(light).toHaveValue("0.8");
    expect(output).toHaveAccessibleDescription(expect.stringContaining("gets output proof"));
    expect(output).toHaveAccessibleDescription(expect.stringContaining("no more changed lines in its code files than the skim size limit, when the PR touches no full review path"));
    expect(output).not.toHaveAccessibleDescription(expect.stringMatching(/\d+ changed lines/));
    expect(light).toHaveAccessibleDescription(expect.stringContaining("gets light review"));
    expect(light).toHaveAccessibleDescription(expect.stringContaining("A handoff run after a merge run whose range has only merges of the base gets skim review."));
    await user.clear(output);
    await user.type(output, "0.65");
    await user.clear(light);
    await user.type(light, ".9");
    await user.click(save(v));
    expect(writeSettings).toHaveBeenCalledWith("WT", { base: 2, note: "", settings });
    const rows = within(main(v).getByRole("list", { name: "Versions" })).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Changed: Output proof threshold, Light review threshold");
  });

  it("Edit and Save of the skim size limit sends it as a whole number; its hint tells what it does", async ({ signal }) => {
    const user = setupUser(signal);
    const settings = { ...v2.settings, skimMaxLines: 120 };
    const writeSettings = vi.fn(async () => settingsVersion({ id: "sv3", number: 3, note: "", settings }));
    const v = view(wt({ writeSettings }), "/settings/WT");
    const f = within(await form(v));
    const field = f.getByRole("textbox", { name: "Skim size limit" });
    expect(field).toHaveValue("50");
    expect(field).toHaveAttribute("inputmode", "numeric");
    expect(field).toHaveAccessibleDescription(expect.stringContaining("gets skim review when the added and removed lines of the code files of its branch are at most this number"));
    await user.clear(field);
    await user.type(field, "120");
    await user.click(save(v));
    expect(writeSettings).toHaveBeenCalledWith("WT", { base: 2, note: "", settings });
    const rows = within(main(v).getByRole("list", { name: "Versions" })).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Changed: Skim size limit");
  });

  it("a skim size limit of 0 is valid; one empty, below 0 or not a whole number is marked, and Save is disabled", async ({ signal }) => {
    const user = setupUser(signal);
    const writeSettings = vi.fn(async () => settingsVersion({ id: "sv3", number: 3, note: "", settings: { ...v2.settings, skimMaxLines: 0 } }));
    const v = view(wt({ writeSettings }), "/settings/WT");
    const field = within(await form(v)).getByRole("textbox", { name: "Skim size limit" });
    for (const bad of ["", "-1", "12.5", "x", "2147483648"]) {
      await user.clear(field);
      if (bad) await user.type(field, bad);
      expect(field, bad).toHaveAttribute("aria-invalid", "true");
      expect(field).toHaveAccessibleDescription(expect.stringContaining("Give a whole number of 0 or more."));
      expect(save(v)).toBeDisabled();
    }
    await user.clear(field);
    await user.type(field, "0");
    expect(field).not.toHaveAttribute("aria-invalid");
    await user.click(save(v));
    expect(writeSettings).toHaveBeenCalledWith("WT", { base: 2, note: "", settings: { ...v2.settings, skimMaxLines: 0 } });
  });

  it("Edit and Save of the max handoff rounds sends it as a whole number, 0 included; its hint tells what it does (WT-921)", async ({ signal }) => {
    const user = setupUser(signal);
    const writeSettings = vi.fn(async () => settingsVersion({ id: "sv3", number: 3, note: "", settings: { ...v2.settings, maxHandoffRounds: 0 } }));
    const v = view(wt({ writeSettings }), "/settings/WT");
    const field = within(await form(v)).getByRole("textbox", { name: "Max handoff rounds" });
    expect(field).toHaveValue("2");
    expect(field).toHaveAttribute("inputmode", "numeric");
    expect(field).toHaveAccessibleDescription(expect.stringContaining("when the run fixes a blocker of the first review, those fixes are round 1. A fix of non-blocking findings alone is no round."));
    expect(field).toHaveAccessibleDescription(expect.stringContaining("After the last round, each open blocker goes to you as a question."));
    expect(field).toHaveAccessibleDescription(expect.stringContaining("With 0, the run fixes no blocker: each blocker of the first review goes to you as a question."));
    for (const bad of ["", "-1", "1.5", "x", "2147483648"]) {
      await user.clear(field);
      if (bad) await user.type(field, bad);
      expect(field, bad).toHaveAttribute("aria-invalid", "true");
      expect(field).toHaveAccessibleDescription(expect.stringContaining("Give a whole number of 0 or more."));
      expect(save(v)).toBeDisabled();
    }
    await user.clear(field);
    await user.type(field, "0");
    expect(field).not.toHaveAttribute("aria-invalid");
    await user.click(save(v));
    expect(writeSettings).toHaveBeenCalledWith("WT", { base: 2, note: "", settings: { ...v2.settings, maxHandoffRounds: 0 } });
    const rows = within(main(v).getByRole("list", { name: "Versions" })).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Changed: Max handoff rounds");
  });

  it("a threshold out of 0 to 1, empty or not a number is marked, and Save is disabled", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(wt(), "/settings/WT");
    const f = within(await form(v));
    for (const name of ["Output proof threshold", "Light review threshold"]) {
      const field = f.getByRole("textbox", { name });
      for (const bad of ["1.2", "-0.1", "x", "0.8.1"]) {
        await user.clear(field);
        await user.type(field, bad);
        expect(field, `${name} ${bad}`).toHaveAttribute("aria-invalid", "true");
        expect(field).toHaveAccessibleDescription(expect.stringContaining("Give a number from 0 to 1."));
        expect(save(v)).toBeDisabled();
      }
      await user.clear(field);
      expect(field, name).toHaveAttribute("aria-invalid", "true");
      await user.type(field, "1");
      expect(field, name).not.toHaveAttribute("aria-invalid");
    }
  });

  it("a threshold with a comma as the decimal mark is valid, and Save sends it as a number", async ({ signal }) => {
    const user = setupUser(signal);
    const writeSettings = vi.fn(async () => settingsVersion({ id: "sv3", number: 3, note: "", settings: { ...v2.settings, outputProofThreshold: 0.65 } }));
    const v = view(wt({ writeSettings }), "/settings/WT");
    const output = within(await form(v)).getByRole("textbox", { name: "Output proof threshold" });
    await user.clear(output);
    await user.type(output, "0,65");
    expect(output).not.toHaveAttribute("aria-invalid");
    await user.click(save(v));
    expect(writeSettings).toHaveBeenCalledWith("WT", { base: 2, note: "", settings: { ...v2.settings, outputProofThreshold: 0.65 } });
  });

  it("a stored threshold that String gives with an exponent loads as valid, and Save is enabled after an edit", async ({ signal }) => {
    const user = setupUser(signal);
    const current = settingsVersion({ settings: { ...v2.settings, outputProofThreshold: 1e-7 } });
    const v = view(wt({ settings: async () => current }), "/settings/WT");
    const f = within(await form(v));
    const output = f.getByRole("textbox", { name: "Output proof threshold" });
    expect(output).toHaveValue("1e-7");
    expect(output).not.toHaveAttribute("aria-invalid");
    await user.selectOptions(f.getByRole("combobox", { name: "Auto merge" }), "never");
    expect(save(v)).toBeEnabled();
  });

  it("the hint of Max runs tells that the --max-runs flag of serve goes over it", async () => {
    const field = within(await form(view(wt(), "/settings/WT"))).getByRole("textbox", { name: "Max runs" });
    expect(field).toHaveAccessibleDescription(expect.stringContaining("The --max-runs flag of serve goes over it."));
  });

  it("releaseCheckWrites of a team that is not WT has the note that only the WT runner uses it; the hint names the branch", async () => {
    const ns = view(fakeClient({ runners: async () => [runnerState("NS")] }), "/settings/NS");
    const nsField = within(await form(ns, "NS")).getByRole("combobox", { name: "Check run writes" });
    expect(nsField).toHaveAccessibleDescription(expect.stringContaining("Only the WT runner uses this setting."));
    const wtField = within(await form(view(wt(), "/settings/WT"))).getByRole("combobox", { name: "Check run writes" });
    expect(wtField).toHaveAccessibleDescription(expect.stringContaining("the open PR of the branch watchtower/release-checks"));
    expect(wtField).not.toHaveAccessibleDescription(expect.stringContaining("Only the WT runner"));
  });
});

// The New team form of the settings page: POST /teams, then the settings of the new team.
describe("new team", () => {
  const made = { team: "AB", createdAt: "2026-11-30T09:00:00.000Z" };
  const newTeam = (v: View) => main(v).findByRole("form", { name: "New team" });
  const make = async (user: ReturnType<typeof setupUser>, v: View, key: string) => {
    const el = within(await newTeam(v));
    await user.type(el.getByRole("textbox", { name: "Team key" }), key);
    await user.click(el.getByRole("button", { name: "Make team" }));
  };

  it.for(["/wt/settings", "/ns/settings"])("shows on %s; Make team is disabled with no key", async (path) => {
    const v = view(wt({ teams: async () => teamRowsOf([{ team: "NS" }, { team: "WT" }]) }), path);
    const el = within(await newTeam(v));
    expect(main(v).getByRole("heading", { level: 2, name: "New team" })).toBeInTheDocument();
    expect(el.getByRole("button", { name: "Make team" })).toBeDisabled();
  });

  it("a 201 puts the row into the switcher and goes to the settings of the new team, with no runner report", async ({ signal }) => {
    const user = setupUser(signal);
    let rows = [{ team: "WT", createdAt: made.createdAt }];
    const createTeam = vi.fn(async () => {
      rows = [made, ...rows];
      return made;
    });
    const { v, at } = viewAt(wt({ teams: async () => rows, createTeam }), "/wt/settings");
    await make(user, v, "AB");
    expect(createTeam).toHaveBeenCalledWith({ team: "AB" });
    await waitFor(() => expect(at.current).toBe("/ab/settings"));
    expect(await form(v, "AB")).toBeInTheDocument();
    const aside = within(v.getByRole("complementary"));
    await user.click(aside.getByRole("button", { name: /^Team [A-Z]+(\.|$)/ }));
    expect(await within(aside.getByRole("dialog", { name: "Teams" })).findByRole("link", { name: "AB, no runner yet" })).toBeInTheDocument();
  });

  // Only a 400 or a 409 is about the key: only they mark the Team key field invalid. Each error describes the field.
  const unknown = "The page does not know if the API made team AB. Reload the page and check the teams.";
  it.for([
    ["a 409", new ApiRequestError(409, { error: "team AB exists" }), "Could not make team AB: team AB exists.", true],
    ["a 400", new ApiRequestError(400, { error: "validation failed", issues: [{ path: "team", message: "Invalid string" }] }), "Could not make team AB: team: Invalid string.", true],
    ["a 403", new ApiRequestError(403, { error: "the token has no admin role" }), "Could not make team AB: the token has no admin role.", false],
    ["a 500", new ApiRequestError(500, { error: "internal error" }), unknown, false],
    ["a failed fetch", new TypeError("Failed to fetch"), unknown, false],
  ] as const)("%s shows the message under the form, and the page stays", async ([, error, text, invalid], { signal }) => {
    const user = setupUser(signal);
    const createTeam = vi.fn(async () => {
      throw error;
    });
    const { v, at } = viewAt(wt({ createTeam }), "/wt/settings");
    await make(user, v, "AB");
    const el = within(await newTeam(v));
    expect(await el.findByRole("alert")).toHaveTextContent(text);
    expect(at.current).toBe("/wt/settings");
    const field = el.getByRole("textbox", { name: "Team key" });
    expect(field).toHaveAccessibleDescription(expect.stringContaining(text));
    if (invalid) expect(field).toBeInvalid();
    else expect(field).not.toBeInvalid();
  });

  it("a failed make gives the focus to the Team key field, after the disabled button lost it, and the error describes the field", async ({ signal }) => {
    const user = setupUser(signal);
    const createTeam = vi.fn(async () => {
      // A real browser blurs the disabled Make team button: the focus is on no element.
      (document.activeElement as HTMLElement | null)?.blur();
      throw new ApiRequestError(409, { error: "team AB exists" });
    });
    const v = view(wt({ createTeam }), "/wt/settings");
    await make(user, v, "AB");
    const el = within(await newTeam(v));
    await el.findByRole("alert");
    const field = el.getByRole("textbox", { name: "Team key" });
    expect(field).toHaveFocus();
    expect(field).toBeInvalid();
    expect(field).toHaveAccessibleDescription(expect.stringContaining("Could not make team AB: team AB exists."));
  });
});

// The Delete team section of a team that is not WT (WT-1082).
describe("delete team", () => {
  const deleted = { team: "NS", revokedTokens: 1, issues: 3, sightings: 0, settingsVersions: 2 };
  // WT and NS have a row and a runner report until the delete, then only WT.
  const ns = (deleteTeam: (team: string) => Promise<typeof deleted>, teams: string[] = ["WT", "NS"]) => {
    let list = teams;
    return wt({
      runners: async () => list.map((t) => runnerState(t)),
      deleteTeam: async (team) => {
        const answer = await deleteTeam(team);
        list = list.filter((t) => t !== team);
        return answer;
      },
    });
  };
  const section = (v: View) => main(v).findByRole("form", { name: "Delete team NS" });
  const deleteButton = (v: View) => main(v).getByRole("button", { name: /^Delet(e|ing)/ });
  const typeKey = async (user: ReturnType<typeof setupUser>, v: View, key: string) => {
    const field = within(await section(v)).getByRole("textbox", { name: "Type NS to confirm" });
    await user.clear(field);
    await user.type(field, key);
  };

  it("WT has no Delete team section", async () => {
    const v = view(wt(), "/wt/settings");
    await form(v);
    expect(main(v).queryByRole("heading", { name: "Delete team" })).not.toBeInTheDocument();
    expect(main(v).queryByRole("form", { name: /^Delete team/ })).not.toBeInTheDocument();
  });

  it("the section shows the confirm text; the Delete button is disabled until the typed key is the key of the team", async ({ signal }) => {
    const user = setupUser(signal);
    const client = ns(async () => deleted);
    const v = view(client, "/ns/settings");
    const el = await section(v);
    expect(main(v).getByRole("heading", { level: 2, name: "Delete team" })).toBeInTheDocument();
    expect(el).toHaveTextContent(
      "Delete team NS? Its open watches end, its active runs stop, its open chats close, and its unfiled extractions are dropped. Its tokens are revoked, and its issue rows, settings and runner reports are removed. Its watches and runs stay as history.",
    );
    expect(within(el).getByRole("textbox", { name: "Type NS to confirm" })).toHaveAccessibleDescription(expect.stringContaining("Delete team NS?"));
    expect(deleteButton(v)).toBeDisabled();
    for (const key of ["ns", "N", "NS ", "WT"]) {
      await typeKey(user, v, key);
      expect(deleteButton(v)).toBeDisabled();
    }
    await typeKey(user, v, "NS");
    expect(deleteButton(v)).toBeEnabled();
    expect(client.teams.delete).not.toHaveBeenCalled();
  });

  it("a 4xx shows the message of the api under the button, and nothing else changes", async ({ signal }) => {
    const user = setupUser(signal);
    const client = ns(async () => {
      throw new ApiRequestError(404, { error: "team NS not found" });
    });
    const { v, at } = viewAt(client, "/ns/settings");
    await typeKey(user, v, "NS");
    await waitFor(() => expect(client.teams.list).toHaveBeenCalled());
    const loads = client.teams.list.mock.calls.length;
    await user.click(deleteButton(v));
    const alert = await within(await section(v)).findByRole("alert");
    expect(alert).toHaveTextContent("Could not delete team NS: team NS not found.");
    // The alert is under the button.
    expect(deleteButton(v).compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(client.teams.delete).toHaveBeenCalledWith("NS");
    expect(at.current).toBe("/ns/settings");
    expect(client.teams.list).toHaveBeenCalledTimes(loads);
    expect(within(await section(v)).getByRole("textbox", { name: "Type NS to confirm" })).toHaveValue("NS");
    expect(deleteButton(v)).toBeEnabled();
    expect(await form(v, "NS")).toBeInTheDocument();
  });

  it("a failed delete gives the focus to the key field, after the disabled button lost it, and the error describes the field but does not mark it invalid", async ({ signal }) => {
    const user = setupUser(signal);
    const client = ns(async () => {
      // A real browser blurs the disabled Delete button: the focus is on no element.
      (document.activeElement as HTMLElement | null)?.blur();
      throw new ApiRequestError(409, { error: "the runner of the team holds its lease" });
    });
    const v = view(client, "/ns/settings");
    await typeKey(user, v, "NS");
    await user.click(deleteButton(v));
    const el = within(await section(v));
    await el.findByRole("alert");
    const field = el.getByRole("textbox", { name: "Type NS to confirm" });
    expect(field).toHaveFocus();
    expect(field).not.toBeInvalid();
    expect(field).toHaveAccessibleDescription(expect.stringContaining("Could not delete team NS: the runner of the team holds its lease."));
  });

  it("a 200 loads the teams of GET /teams again and goes to the Dashboard of WT when the last team is the deleted team", async ({ signal }) => {
    const user = setupUser(signal);
    const client = ns(async () => deleted);
    const { v, at } = viewAt(client, "/ns/settings");
    await typeKey(user, v, "NS");
    await waitFor(() => expect(client.teams.list).toHaveBeenCalled());
    localStorage.setItem(LAST_TEAM_KEY, "NS");
    const loads = client.teams.list.mock.calls.length;
    await user.click(deleteButton(v));
    await waitFor(() => expect(at.current).toBe("/wt/dashboard"));
    expect(client.teams.delete).toHaveBeenCalledWith("NS");
    expect(client.teams.list.mock.calls.length).toBeGreaterThan(loads);
    // The team switcher has no NS after the load.
    const aside = within(v.getByRole("complementary"));
    await user.click(aside.getByRole("button", { name: /^Team [A-Z]+(\.|$)/ }));
    const teams = within(aside.getByRole("dialog", { name: "Teams" }));
    expect(await teams.findByRole("link", { name: /^WT,/ })).toBeInTheDocument();
    expect(teams.queryByRole("link", { name: /^NS,/ })).not.toBeInTheDocument();
  });

  it("a 200 goes to the Dashboard of the last team in localStorage when it is another team", async ({ signal }) => {
    const user = setupUser(signal);
    const client = ns(async () => deleted, ["WT", "AB", "NS"]);
    const { v, at } = viewAt(client, "/ns/settings");
    await typeKey(user, v, "NS");
    await waitFor(() => expect(client.teams.list).toHaveBeenCalled());
    localStorage.setItem(LAST_TEAM_KEY, "AB");
    await user.click(deleteButton(v));
    await waitFor(() => expect(at.current).toBe("/ab/dashboard"));
  });

  it("a 200 with no last team in localStorage goes to the Dashboard of WT", async ({ signal }) => {
    const user = setupUser(signal);
    const client = ns(async () => deleted);
    const { v, at } = viewAt(client, "/ns/settings");
    await typeKey(user, v, "NS");
    await waitFor(() => expect(client.teams.list).toHaveBeenCalled());
    localStorage.removeItem(LAST_TEAM_KEY);
    await user.click(deleteButton(v));
    await waitFor(() => expect(at.current).toBe("/wt/dashboard"));
  });

  it.for([
    ["no answer in time", () => new ApiTimeoutError(30_000)],
    ["a 500", () => new ApiRequestError(500, { error: "internal error" })],
    ["a 502 with no JSON body", () => new ApiRequestError(502, null)],
    ["a 200 whose body the client cannot read", () => new UnreadableBodyError(200, new SyntaxError("Unexpected end of JSON input"))],
    ["a 200 whose body does not agree with the schema", () => Object.assign(new Error("invalid body"), { name: "ZodError" })],
    ["a failed fetch", () => new TypeError("Failed to fetch")],
  ] as const)("%s: an error under the button says to reload the page and check the teams", async ([, error], { signal }) => {
    const user = setupUser(signal);
    const client = ns(async () => {
      throw error();
    });
    const { v, at } = viewAt(client, "/ns/settings");
    await typeKey(user, v, "NS");
    await user.click(deleteButton(v));
    const alert = await within(await section(v)).findByRole("alert");
    expect(alert).toHaveTextContent("The page does not know if the API deleted team NS. Reload the page and check the teams.");
    expect(deleteButton(v).compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(at.current).toBe("/ns/settings");
  });
});

// The report of the runner of the team names the entries of the lists that match no file of the target repo, with the
// version that it checked.
describe("the globs that match no file of the target repo (WT-1072)", () => {
  const report = (targetRepo: NonNullable<RunnerState["report"]>["targetRepo"]) => ({
    claimStop: null,
    usageLimit: null,
    repo: null,
    contract: null,
    slots: null,
    host: null,
    code: null,
    openPrs: null,
    targetRepo,
    linear: null,
    reportedAt: "2026-11-28T09:00:00.000Z",
  });
  const target = (unmatchedPaths: UnmatchedPaths | null) => ({ mode: "stack" as const, missing: [], error: null, worktreeFailure: null, unmatchedPaths });
  // A runner that holds the lease of the team: the page warns only from the report of such a runner.
  const lease = (ms: number) => ({ runner: "11111111-1111-4111-8111-111111111111", pid: 40, expiresAt: new Date(Date.now() + ms).toISOString() });
  const live = (team: string, overrides: Partial<RunnerState> = {}) => runnerState(team, { lease: lease(10 * 60_000), ...overrides });
  const withRunner = (runner: RunnerState, overrides: Parameters<typeof fakeClient>[0] = {}) => wt({ runners: async () => [runner], ...overrides });
  // The status under the list of the label.
  const warning = async (v: View, label: string, team = "WT") => {
    const f = within(await form(v, team));
    return within(f.getByRole("textbox", { name: label }).closest<HTMLElement>(".field")!).getByRole("status");
  };
  // Waits for the end of the first load of the runners, and for its render.
  const loaded = async (client: ReturnType<typeof fakeClient>) => {
    await waitFor(() => expect(client.runners.list).toHaveBeenCalled());
    await act(async () => void (await client.runners.list.mock.results[0]!.value));
  };

  it.each([
    ["no report", live("WT")],
    ["targetRepo null", live("WT", { report: report(null) })],
    ["unmatchedPaths null", live("WT", { report: report(target(null)) })],
    ["both lists empty", live("WT", { report: report(target({ settingsVersionId: "sv2", mergeHoldPaths: [], fullReviewPaths: [] })) })],
  ])("%s: no warning under the lists, and the statuses stay in the page", async (_name, runner) => {
    const client = withRunner(runner);
    const v = view(client, "/wt/settings");
    await loaded(client);
    for (const label of ["Merge hold paths", "Full review paths"]) {
      const status = await warning(v, label);
      expect(status).toBeEmptyDOMElement();
      expect(status).toHaveClass("field-warn");
    }
    expect(main(v).queryByText(/match no file/)).not.toBeInTheDocument();
  });

  it("merge hold paths that match no file: the warning under Merge hold paths, with the version and the entries", async () => {
    const unmatched = { settingsVersionId: "sv2", mergeHoldPaths: ["infra/**", "Dockerfile"], fullReviewPaths: [] };
    const v = view(withRunner(live("WT", { report: report(target(unmatched)) })), "/wt/settings");
    const hold = await warning(v, "Merge hold paths");
    await waitFor(() => expect(hold).toHaveTextContent(/^In version 2, these globs match no file of the target repo: infra\/\*\*, Dockerfile\.$/));
    expect(hold).toHaveClass("field-warn");
    expect(within(hold).getAllByText(/^(infra\/\*\*|Dockerfile)$/).map((c) => c.tagName)).toEqual(["CODE", "CODE"]);
    expect(await warning(v, "Full review paths")).toBeEmptyDOMElement();
  });

  it("full review paths that match no file: the warning under Full review paths, with its entries", async () => {
    const unmatched = { settingsVersionId: "sv2", mergeHoldPaths: [], fullReviewPaths: ["packages/gate/**"] };
    const v = view(withRunner(live("WT", { report: report(target(unmatched)) })), "/wt/settings");
    const full = await warning(v, "Full review paths");
    await waitFor(() => expect(full).toHaveTextContent(/^In version 2, these globs match no file of the target repo: packages\/gate\/\*\*\.$/));
    expect(await warning(v, "Merge hold paths")).toBeEmptyDOMElement();
  });

  it("the textbox of each list names its warning in its description", async () => {
    const unmatched = { settingsVersionId: "sv2", mergeHoldPaths: ["infra/**"], fullReviewPaths: ["gate.ts"] };
    const v = view(withRunner(live("WT", { report: report(target(unmatched)) })), "/wt/settings");
    const f = within(await form(v));
    for (const [label, entry] of [["Merge hold paths", "infra/**"], ["Full review paths", "gate.ts"]] as const) {
      await waitFor(() =>
        expect(f.getByRole("textbox", { name: label })).toHaveAccessibleDescription(
          expect.stringContaining(`these globs match no file of the target repo: ${entry}.`),
        ),
      );
    }
  });

  it("both lists empty: the description of each textbox has no warning", async () => {
    const empty = { settingsVersionId: "sv2", mergeHoldPaths: [], fullReviewPaths: [] };
    const client = withRunner(live("WT", { report: report(target(empty)) }));
    const v = view(client, "/wt/settings");
    await loaded(client);
    const f = within(await form(v));
    for (const label of ["Merge hold paths", "Full review paths"]) {
      expect(f.getByRole("textbox", { name: label })).not.toHaveAccessibleDescription(expect.stringContaining("match no file"));
    }
  });

  it("a later report brings the warning into the same status under the list", async () => {
    let runner = live("WT", { report: report(target(null)) });
    const client = wt({ runners: async () => [runner] });
    const v = view(client, "/wt/settings");
    await loaded(client);
    const hold = await warning(v, "Merge hold paths");
    expect(hold).toBeEmptyDOMElement();
    runner = live("WT", { report: report(target({ settingsVersionId: "sv2", mergeHoldPaths: ["infra/**"], fullReviewPaths: [] })) });
    await act(async () => changes.change("runner_report"));
    await waitFor(() => expect(hold).toHaveTextContent("In version 2, these globs match no file of the target repo: infra/**."));
    expect(hold).toBeInTheDocument();
  });

  it("a check of another version than the current version of the form: no warning", async () => {
    const unmatched = { settingsVersionId: "sv1", mergeHoldPaths: ["infra/**"], fullReviewPaths: ["gate.ts"] };
    const client = withRunner(live("WT", { report: report(target(unmatched)) }));
    const v = view(client, "/wt/settings");
    await loaded(client);
    expect(await warning(v, "Merge hold paths")).toBeEmptyDOMElement();
    expect(await warning(v, "Full review paths")).toBeEmptyDOMElement();
  });

  it("a save moves the form to a new version that the runner did not check yet: the warning goes", async ({ signal }) => {
    const user = setupUser(signal);
    const unmatched = { settingsVersionId: "sv2", mergeHoldPaths: ["infra/**"], fullReviewPaths: [] };
    const writeSettings = vi.fn(async (_team: string, input: { note: string; settings: SettingsVersion["settings"] }) =>
      settingsVersion({ id: "sv3", number: 3, note: input.note, settings: input.settings }),
    );
    const v = view(withRunner(live("WT", { report: report(target(unmatched)) }), { writeSettings }), "/wt/settings");
    const hold = await warning(v, "Merge hold paths");
    await waitFor(() => expect(hold).toHaveTextContent("In version 2, these globs match no file of the target repo: infra/**."));
    await user.type(main(v).getByRole("textbox", { name: "Max runs" }), "0");
    await user.click(save(v));
    expect(await main(v).findByText("Saved version 3.")).toBeInTheDocument();
    expect(hold).toBeEmptyDOMElement();
  });

  it("a team with no version: the check of the defaults warns with the defaults", async () => {
    const defaults = { settingsVersionId: null, mergeHoldPaths: [".devcontainer/**"], fullReviewPaths: [] };
    const v = view(fakeClient({ runners: async () => [live("NS", { report: report(target(defaults)) })] }), "/ns/settings");
    const hold = await warning(v, "Merge hold paths", "NS");
    await waitFor(() => expect(hold).toHaveTextContent(/^In the defaults, these globs match no file of the target repo: \.devcontainer\/\*\*\.$/));
  });

  it("a team with no version: a check of a version gives no warning", async () => {
    const checked = { settingsVersionId: "sv9", mergeHoldPaths: [".devcontainer/**"], fullReviewPaths: [] };
    const client = fakeClient({ runners: async () => [live("NS", { report: report(target(checked)) })] });
    const v = view(client, "/ns/settings");
    await loaded(client);
    expect(await warning(v, "Merge hold paths", "NS")).toBeEmptyDOMElement();
  });

  it.each([
    ["a released lease", null],
    ["an expired lease", lease(-60_000)],
  ])("%s keeps the last report: no warning under the lists", async (_name, held) => {
    const unmatched = { settingsVersionId: "sv2", mergeHoldPaths: ["sv2/infra/**"], fullReviewPaths: ["sv2/infra/**"] };
    const client = withRunner(runnerState("WT", { lease: held, report: report(target(unmatched)) }));
    const v = view(client, "/wt/settings");
    await loaded(client);
    expect(await warning(v, "Merge hold paths")).toBeEmptyDOMElement();
    expect(await warning(v, "Full review paths")).toBeEmptyDOMElement();
  });

  it("the same report from a runner that holds the lease: the warning under each list", async () => {
    const unmatched = { settingsVersionId: "sv2", mergeHoldPaths: ["sv2/infra/**"], fullReviewPaths: ["sv2/infra/**"] };
    const v = view(withRunner(live("WT", { report: report(target(unmatched)) })), "/wt/settings");
    for (const label of ["Merge hold paths", "Full review paths"]) {
      const status = await warning(v, label);
      await waitFor(() => expect(status).toHaveTextContent("In version 2, these globs match no file of the target repo: sv2/infra/**."));
    }
  });

  it("a failed refresh of the runners: the warning goes", async () => {
    const unmatched = { settingsVersionId: "sv2", mergeHoldPaths: ["infra/**"], fullReviewPaths: [] };
    let load = async () => [live("WT", { report: report(target(unmatched)) })];
    const client = wt({ runners: () => load() });
    const v = view(client, "/wt/settings");
    const hold = await warning(v, "Merge hold paths");
    await waitFor(() => expect(hold).toHaveTextContent("In version 2, these globs match no file of the target repo: infra/**."));
    load = async () => Promise.reject(new Error("down"));
    await act(async () => changes.change("runner_report"));
    await waitFor(() => expect(client.runners.list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(hold).toBeEmptyDOMElement());
  });
});

describe("settings version page", () => {
  it("shows each key that changed from the version before, with its old and new value, and all the values", async () => {
    const v = view(wt(), "/wt/settings/versions/2");
    const changes = await main(v).findByRole("list", { name: "Changed keys" });
    expect(main(v).getByRole("heading", { level: 2, name: "Changes from v1" })).toBeInTheDocument();
    const items = within(changes).getAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent("Auto mergeOldneverNewrules");
    const meta = main(v).getByRole("heading", { level: 1 }).nextElementSibling!;
    expect(meta).toHaveTextContent(/^current.*Merge by the rules$/);
    const values = main(v).getByRole("region", { name: "Values" });
    expect(values).toHaveTextContent("Max runs5");
    expect(values).toHaveTextContent("Check run writesoff");
    expect(values).toHaveTextContent("Output proof threshold0.8");
    expect(values).toHaveTextContent("Light review threshold0.8");
    expect(values).toHaveTextContent("Skim size limit50");
    expect(values).toHaveTextContent("Run modelsnone");
    expect(within(values).getByText("docs/adrs/**")).toBeInTheDocument();
  });

  it("shows the team key for a null Linear team, and the Linear team when it is set", async () => {
    const v3 = settingsVersion({ id: "sv3", number: 3, settings: { ...v2.settings, linearTeam: "DEV" } });
    const v = view(
      wt({ settingsVersions: async () => [v3, v2, v1], settingsVersion: async (_team, number) => ({ 1: v1, 2: v2, 3: v3 })[number]! }),
      "/wt/settings/versions/3",
    );
    const values = await main(v).findByRole("region", { name: "Values" });
    expect(values).toHaveTextContent("Linear teamDEV");
    const changed = within(main(v).getByRole("list", { name: "Changed keys" })).getByRole("listitem", { name: "Linear team" });
    expect(changed).toHaveTextContent("OldWTNewDEV");
  });

  it("shows whole team for a null Linear project, and the project when it is set", async () => {
    const v3 = settingsVersion({ id: "sv3", number: 3, settings: { ...v2.settings, linearProject: "nest-scout-5f0c1a2b3c4d" } });
    const v = view(
      wt({ settingsVersions: async () => [v3, v2, v1], settingsVersion: async (_team, number) => ({ 1: v1, 2: v2, 3: v3 })[number]! }),
      "/wt/settings/versions/3",
    );
    const values = await main(v).findByRole("region", { name: "Values" });
    expect(values).toHaveTextContent("Linear projectnest-scout-5f0c1a2b3c4d");
    const changed = within(main(v).getByRole("list", { name: "Changed keys" })).getByRole("listitem", { name: "Linear project" });
    expect(changed).toHaveTextContent("Oldwhole teamNewnest-scout-5f0c1a2b3c4d");
  });

  // Null of maxOpenPrs means no limit.
  it("shows no limit for a null max open PRs, and on for check run writes", async () => {
    const v3 = settingsVersion({ id: "sv3", number: 3, settings: { ...v2.settings, maxOpenPrs: null, releaseCheckWrites: true } });
    const v = view(
      wt({ settingsVersions: async () => [v3, v2, v1], settingsVersion: async (_team, number) => ({ 1: v1, 2: v2, 3: v3 })[number]! }),
      "/wt/settings/versions/3",
    );
    const values = await main(v).findByRole("region", { name: "Values" });
    expect(values).toHaveTextContent("Max open PRsno limit");
    expect(values).toHaveTextContent("Check run writeson");
  });

  it("version 1 shows all keys, with only the new value", async () => {
    const v = view(wt(), "/wt/settings/versions/1");
    const changes = await main(v).findByRole("list", { name: "Changed keys" });
    expect(within(changes).getAllByRole("listitem", { name: /./ }).map((i) => i.getAttribute("aria-label"))).toEqual([
      "Merge main",
      "Auto merge",
      "Merge hold paths",
      "Handoff after dev",
      "Dev after scoping",
      "Full review paths",
      "Test paths",
      "Output proof threshold",
      "Light review threshold",
      "Skim size limit",
      "Max handoff rounds",
      "Max runs",
      "Max open PRs",
      "Check run writes",
      "Run models",
      "Linear team",
      "Linear project",
    ]);
    expect(within(changes).queryByText("Old")).not.toBeInTheDocument();
  });
});

describe("run models of a version", () => {
  it("the values show each kind with its model and its effort, and default for a null field", async () => {
    const v3 = settingsVersion({
      id: "sv3",
      number: 3,
      settings: { ...v2.settings, runModels: { dev: { model: "claude-opus-5-5", effort: "xhigh" }, chat: { model: null, effort: "low" }, check: { model: "claude-haiku-5-5", effort: null } } },
    });
    const v = view(
      wt({ settingsVersions: async () => [v3, v2, v1], settingsVersion: async (_team, number) => ({ 1: v1, 2: v2, 3: v3 })[number]! }),
      "/wt/settings/versions/3",
    );
    const changes = await main(v).findByRole("list", { name: "Changed keys" });
    expect(within(changes).getByRole("listitem", { name: "Run models" })).toHaveTextContent(
      "Run modelsOldnoneNewdev: claude-opus-5-5, extra high effortchat: default model, low effortcheck: claude-haiku-5-5, default effort",
    );
  });

  it("the changes and the values list the kinds in the order of the Run models table, not in the stored order", async () => {
    const v3 = settingsVersion({
      id: "sv3",
      number: 3,
      settings: {
        ...v2.settings,
        runModels: { check: { model: "claude-haiku-5-5", effort: null }, handoff: { model: null, effort: "high" }, scoping: { model: "claude-opus-5-5", effort: null } },
      },
    });
    const v = view(
      wt({ settingsVersions: async () => [v3, v2, v1], settingsVersion: async (_team, number) => ({ 1: v1, 2: v2, 3: v3 })[number]! }),
      "/wt/settings/versions/3",
    );
    const kinds = (box: HTMLElement) => within(box).getAllByText(/^(scoping|dev|handoff|merge|answer|chat|check):/).map((c) => c.textContent!.split(":")[0]);
    const changes = await main(v).findByRole("list", { name: "Changed keys" });
    expect(kinds(within(changes).getByRole("listitem", { name: "Run models" }))).toEqual(["scoping", "handoff", "check"]);
    expect(kinds(main(v).getByRole("region", { name: "Values" }))).toEqual(["scoping", "handoff", "check"]);
  });
});
