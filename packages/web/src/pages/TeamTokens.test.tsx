import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, ApiTimeoutError, type TeamToken, type TeamTokenCreate, UnreadableBodyError } from "@watchtower/contract";
import { mockClipboard } from "../test/clipboard.ts";
import { teamToken } from "../test/fixtures.ts";
import { changes, fakeClient, setupUser, view, type View } from "../test/render.tsx";
import { REVOKE_CONFIRM, unseenHint } from "./TeamTokens.tsx";

const main = (v: View) => within(v.getByRole("main"));
const TOKEN = "wtp.eyJ2IjoxLCJ0ZWFtIjoiTlMiLCJyZXBvIjoiYnV6ZHlrL25lc3Qtc2NvdXQifQ.c2VjcmV0";
const made = { ...teamToken({ id: "0a7b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", createdAt: "2026-11-24T09:00:00.000Z" }), token: TOKEN };

// A store of the tokens: the make puts its row first, the revoke sets revokedAt, the list gives the rows in store order.
function store(rows: TeamToken[] = []) {
  let list = [...rows];
  return {
    teamTokens: vi.fn(async () => list.map((t) => ({ ...t }))),
    createTeamToken: vi.fn(async (_input: TeamTokenCreate) => {
      const { token: _, ...row } = made;
      list = [row, ...list];
      return made;
    }),
    revokeTeamToken: vi.fn(async (id: string) => {
      list = list.map((t) => (t.id === id ? { ...t, revokedAt: t.revokedAt ?? "2026-11-24T10:00:00.000Z" } : t));
      return list.find((t) => t.id === id)!;
    }),
  };
}

const rowsOf = async (v: View) => {
  const table = await main(v).findByRole("table", { name: "Tokens" });
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .map((r) => [...r.querySelectorAll("th, td")].map((c) => c.textContent));
};

afterEach(() => vi.restoreAllMocks());

describe("tokens page", () => {
  it("is the Tokens tab of the settings, after Runner and Bundles", async () => {
    const v = view(fakeClient(), "/settings/tokens");
    expect(await main(v).findByRole("heading", { level: 1, name: "Settings" })).toBeInTheDocument();
    const tabs = within(main(v).getByRole("navigation", { name: "Settings" })).getAllByRole("link");
    expect(tabs.map((t) => [t.textContent, t.getAttribute("href"), t.getAttribute("aria-current")])).toEqual([
      ["Runner", "/wt/settings", null],
      ["Bundles", "/wt/settings/bundles", null],
      ["Tokens", "/wt/settings/tokens", "page"],
    ]);
    expect(within(v.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
    expect(await main(v).findByText("No tokens yet.")).toBeInTheDocument();
  });

  it("lists the tokens in the order of the api: team, repo, made at, and Revoked at or a Revoke button", async () => {
    const old = teamToken({ id: "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e", team: "AB", repo: "o/a", createdAt: "2026-11-01T10:00:00.000Z", revokedAt: "2026-11-02T10:00:00.000Z" });
    const v = view(fakeClient({ teamTokens: async () => [teamToken(), old] }), "/settings/tokens");
    const table = await main(v).findByRole("table", { name: "Tokens" });
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Team", "Repo", "Made", "Revoked"]);
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getByRole("rowheader").textContent)).toEqual(["NS", "AB"]);
    expect(within(rows[0]!).getByRole("time")).toHaveAttribute("dateTime", teamToken().createdAt);
    expect(within(rows[0]!).getByRole("button", { name: "Revoke the token of NS for buzdyk/nest-scout" })).toHaveTextContent("Revoke");
    expect(within(rows[1]!).queryByRole("button")).toBeNull();
    // A narrow cell breaks the line after the "/" of the repo, not in the middle of a word.
    expect(rows[0]!.querySelector("td.mono")!.innerHTML).toBe("buzdyk/<wbr>nest-scout");
    expect(within(rows[1]!).getAllByRole("time").map((t) => t.getAttribute("dateTime"))).toEqual([old.createdAt, old.revokedAt]);
  });

  it("a revoke and a make in a list of two keep the list newest first", async ({ signal }) => {
    const user = setupUser(signal);
    const newer = teamToken({ id: "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f", team: "AB", repo: "o/a", createdAt: "2026-11-22T10:00:00.000Z" });
    const v = view(fakeClient(store([newer, teamToken()])), "/settings/tokens");
    expect((await rowsOf(v)).map((r) => r[0])).toEqual(["AB", "NS"]);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await user.click(main(v).getByRole("button", { name: "Revoke the token of NS for buzdyk/nest-scout" }));
    await waitFor(async () => expect((await rowsOf(v)).map((r) => r[1])).toEqual(["o/a", "buzdyk/nest-scout"]));
    expect((await rowsOf(v))[1]![3]).not.toBe("Revoke");
    const form = main(v).getByRole("form", { name: "New token" });
    await user.type(within(form).getByRole("textbox", { name: "Team key" }), "NS");
    await user.type(within(form).getByRole("textbox", { name: "Repo" }), "buzdyk/nest-scout");
    await user.click(within(form).getByRole("button", { name: "Make token" }));
    await main(v).findByRole("region", { name: "Token of NS for buzdyk/nest-scout" });
    expect((await rowsOf(v)).map((r) => [r[0], r[3]])).toEqual([
      ["NS", "Revoke"],
      ["AB", "Revoke"],
      ["NS", expect.not.stringMatching(/^Revoke$/)],
    ]);
  });

  it("makes a token: the box shows it once with Copy, a load on a change keeps it, and leaving the page or a reload drops it", async ({ signal }) => {
    const user = setupUser(signal);
    const writeText = mockClipboard();
    const tokens = store();
    const client = fakeClient(tokens);
    const v = view(client, "/settings/tokens");
    await main(v).findByText("No tokens yet.");
    const form = main(v).getByRole("form", { name: "New token" });
    const make = within(form).getByRole("button", { name: "Make token" });
    expect(make).toBeDisabled();
    await user.type(within(form).getByRole("textbox", { name: "Team key" }), "NS");
    await user.type(within(form).getByRole("textbox", { name: "Repo" }), " buzdyk/nest-scout ");
    await user.click(make);
    expect(tokens.createTeamToken).toHaveBeenCalledWith({ team: "NS", repo: "buzdyk/nest-scout" });
    const box = await main(v).findByRole("region", { name: "Token of NS for buzdyk/nest-scout" });
    // The heading of the box has the focus, so a screen reader reads the token next.
    expect(within(box).getByRole("heading", { level: 2 })).toHaveFocus();
    expect(within(box).getByText(TOKEN)).toBeInTheDocument();
    expect(box).toHaveTextContent("Copy it now. Watch Tower does not show it again.");
    await user.click(within(box).getByRole("button", { name: "Copy token" }));
    expect(writeText).toHaveBeenCalledWith(TOKEN);
    // The form is empty for the next token, and the list has the row with no token.
    expect(within(form).getByRole("textbox", { name: "Team key" })).toHaveValue("");
    expect(await rowsOf(v)).toEqual([["NS", "buzdyk/nest-scout", expect.any(String), "Revoke"]]);
    // A load of the list on a change keeps the box.
    await act(async () => changes.change("team_tokens"));
    await waitFor(() => expect(tokens.teamTokens).toHaveBeenCalledTimes(2));
    expect(main(v).getByRole("region", { name: "Token of NS for buzdyk/nest-scout" })).toBeInTheDocument();
    // Another tab, then back: the box is gone.
    await user.click(within(main(v).getByRole("navigation", { name: "Settings" })).getByRole("link", { name: "Bundles" }));
    await user.click(within(main(v).getByRole("navigation", { name: "Settings" })).getByRole("link", { name: "Tokens" }));
    expect(await rowsOf(v)).toEqual([["NS", "buzdyk/nest-scout", expect.any(String), "Revoke"]]);
    expect(main(v).queryByText(TOKEN)).toBeNull();
    // A reload of the page: the list has the row, and no token.
    cleanup();
    const again = view(client, "/settings/tokens");
    expect(await rowsOf(again)).toHaveLength(1);
    expect(main(again).queryByText(TOKEN)).toBeNull();
    expect(main(again).queryByRole("region", { name: /^Token of/ })).toBeNull();
  });

  it("Close drops the box, and the heading of the form gets the focus", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(store()), "/settings/tokens");
    const form = await main(v).findByRole("form", { name: "New token" });
    await user.type(within(form).getByRole("textbox", { name: "Team key" }), "NS");
    await user.type(within(form).getByRole("textbox", { name: "Repo" }), "buzdyk/nest-scout");
    await user.click(within(form).getByRole("button", { name: "Make token" }));
    const box = await main(v).findByRole("region", { name: "Token of NS for buzdyk/nest-scout" });
    await user.click(within(box).getByRole("button", { name: "Close" }));
    expect(main(v).queryByText(TOKEN)).toBeNull();
    expect(main(v).getByRole("heading", { level: 2, name: "New token" })).toHaveFocus();
  });

  it("a revoke of the made token drops the box", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(store()), "/settings/tokens");
    const form = await main(v).findByRole("form", { name: "New token" });
    await user.type(within(form).getByRole("textbox", { name: "Team key" }), "NS");
    await user.type(within(form).getByRole("textbox", { name: "Repo" }), "buzdyk/nest-scout");
    await user.click(within(form).getByRole("button", { name: "Make token" }));
    await main(v).findByRole("region", { name: "Token of NS for buzdyk/nest-scout" });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await user.click(main(v).getByRole("button", { name: "Revoke the token of NS for buzdyk/nest-scout" }));
    await waitFor(() => expect(main(v).queryByRole("region", { name: /^Token of/ })).toBeNull());
    expect(main(v).queryByText(TOKEN)).toBeNull();
  });

  it("a load of the list that brings the revoke of the made token drops the box", async ({ signal }) => {
    const user = setupUser(signal);
    const tokens = store();
    const v = view(fakeClient(tokens), "/settings/tokens");
    const form = await main(v).findByRole("form", { name: "New token" });
    await user.type(within(form).getByRole("textbox", { name: "Team key" }), "NS");
    await user.type(within(form).getByRole("textbox", { name: "Repo" }), "buzdyk/nest-scout");
    await user.click(within(form).getByRole("button", { name: "Make token" }));
    await main(v).findByRole("region", { name: "Token of NS for buzdyk/nest-scout" });
    // Another tab revokes the token, and the change loads the list again.
    await tokens.revokeTeamToken(made.id);
    await act(async () => changes.change("team_tokens"));
    await waitFor(() => expect(main(v).queryByRole("region", { name: /^Token of/ })).toBeNull());
    expect(main(v).queryByText(TOKEN)).toBeNull();
  });

  it("a load of the list that brings the revoke of the made token moves the focus from Copy to the heading of the form", async ({ signal }) => {
    const user = setupUser(signal);
    const tokens = store();
    const v = view(fakeClient(tokens), "/settings/tokens");
    const form = await main(v).findByRole("form", { name: "New token" });
    await user.type(within(form).getByRole("textbox", { name: "Team key" }), "NS");
    await user.type(within(form).getByRole("textbox", { name: "Repo" }), "buzdyk/nest-scout");
    await user.click(within(form).getByRole("button", { name: "Make token" }));
    const box = await main(v).findByRole("region", { name: "Token of NS for buzdyk/nest-scout" });
    act(() => within(box).getByRole("button", { name: "Copy token" }).focus());
    // Another tab revokes the token, and the load of the list hides the box with the focus in it.
    await tokens.revokeTeamToken(made.id);
    await act(async () => changes.change("team_tokens"));
    await waitFor(() => expect(main(v).queryByRole("region", { name: /^Token of/ })).toBeNull());
    expect(main(v).getByRole("heading", { level: 2, name: "New token" })).toHaveFocus();
  });

  it("a blur with no target as the box goes away keeps the focus move to the heading of the form", async ({ signal }) => {
    const user = setupUser(signal);
    const tokens = store();
    const v = view(fakeClient(tokens), "/settings/tokens");
    const form = await main(v).findByRole("form", { name: "New token" });
    await user.type(within(form).getByRole("textbox", { name: "Team key" }), "NS");
    await user.type(within(form).getByRole("textbox", { name: "Repo" }), "buzdyk/nest-scout");
    await user.click(within(form).getByRole("button", { name: "Make token" }));
    const box = await main(v).findByRole("region", { name: "Token of NS for buzdyk/nest-scout" });
    const copy = within(box).getByRole("button", { name: "Copy token" });
    act(() => copy.focus());
    await tokens.revokeTeamToken(made.id);
    // A real browser blurs the removed Copy button with no target.
    fireEvent.blur(copy, { relatedTarget: null });
    await act(async () => changes.change("team_tokens"));
    await waitFor(() => expect(main(v).queryByRole("region", { name: /^Token of/ })).toBeNull());
    expect(main(v).getByRole("heading", { level: 2, name: "New token" })).toHaveFocus();
  });

  it("a move of the focus out of the box clears the flag, so a later hide of the box moves no focus", async ({ signal }) => {
    const user = setupUser(signal);
    const tokens = store();
    const v = view(fakeClient(tokens), "/settings/tokens");
    const form = await main(v).findByRole("form", { name: "New token" });
    const team = within(form).getByRole("textbox", { name: "Team key" });
    await user.type(team, "NS");
    await user.type(within(form).getByRole("textbox", { name: "Repo" }), "buzdyk/nest-scout");
    await user.click(within(form).getByRole("button", { name: "Make token" }));
    const box = await main(v).findByRole("region", { name: "Token of NS for buzdyk/nest-scout" });
    act(() => within(box).getByRole("button", { name: "Copy token" }).focus());
    // The focus goes to the form, then to no element.
    act(() => team.focus());
    act(() => team.blur());
    expect(document.activeElement).toBe(document.body);
    await tokens.revokeTeamToken(made.id);
    await act(async () => changes.change("team_tokens"));
    await waitFor(() => expect(main(v).queryByRole("region", { name: /^Token of/ })).toBeNull());
    expect(document.activeElement).toBe(document.body);
  });

  it("shows the error of a 400 under the form, and shows no box", async ({ signal }) => {
    const user = setupUser(signal);
    const createTeamToken = vi.fn(async () => {
      // The body of the 400 of the api for a repo with no owner.
      throw new ApiRequestError(400, {
        error: "validation failed",
        issues: [{ path: "repo", message: "Invalid string: must match pattern /^[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+$/" }],
      });
    });
    const v = view(fakeClient({ createTeamToken }), "/settings/tokens");
    const form = await main(v).findByRole("form", { name: "New token" });
    await user.type(within(form).getByRole("textbox", { name: "Team key" }), "NS");
    await user.type(within(form).getByRole("textbox", { name: "Repo" }), "nest-scout");
    await user.click(within(form).getByRole("button", { name: "Make token" }));
    const alert = await within(form).findByRole("alert");
    expect(alert).toHaveTextContent(/^Could not make the token: repo: Invalid string/);
    // The values stay, so the user can fix them.
    expect(within(form).getByRole("textbox", { name: "Repo" })).toHaveValue("nest-scout");
    expect(main(v).queryByRole("region", { name: /^Token of/ })).toBeNull();
    // A 400 made no token, so the error does not say to revoke one.
    expect(alert).not.toHaveTextContent("revoke");
  });

  it("a failed make gives the focus to the field that the 400 names, after the disabled button lost it", async ({ signal }) => {
    const user = setupUser(signal);
    const createTeamToken = vi.fn(async () => {
      // A real browser blurs the disabled Make token button: the focus is on no element.
      (document.activeElement as HTMLElement | null)?.blur();
      throw new ApiRequestError(400, {
        error: "validation failed",
        issues: [{ path: "repo", message: "Invalid string: must match pattern /^[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+$/" }],
      });
    });
    const v = view(fakeClient({ createTeamToken }), "/settings/tokens");
    const form = await main(v).findByRole("form", { name: "New token" });
    await user.type(within(form).getByRole("textbox", { name: "Team key" }), "NS");
    await user.type(within(form).getByRole("textbox", { name: "Repo" }), "nest-scout");
    await user.click(within(form).getByRole("button", { name: "Make token" }));
    await within(form).findByRole("alert");
    expect(within(form).getByRole("textbox", { name: "Repo" })).toHaveFocus();
  });

  it("a make that times out after the api made the token says to revoke the new row of the list", async ({ signal }) => {
    const user = setupUser(signal);
    const tokens = store();
    // The api makes the token, then the answer does not come in time.
    tokens.createTeamToken.mockImplementationOnce(async () => {
      const { token: _, ...row } = made;
      tokens.teamTokens.mockImplementation(async () => [{ ...row }]);
      throw new ApiTimeoutError(15_000);
    });
    const v = view(fakeClient(tokens), "/settings/tokens");
    const form = await main(v).findByRole("form", { name: "New token" });
    await user.type(within(form).getByRole("textbox", { name: "Team key" }), "NS");
    await user.type(within(form).getByRole("textbox", { name: "Repo" }), "buzdyk/nest-scout");
    await user.click(within(form).getByRole("button", { name: "Make token" }));
    const alert = await within(form).findByRole("alert");
    expect(alert).toHaveTextContent(/^Could not make the token: /);
    expect(alert).toHaveTextContent(unseenHint({ team: "NS", repo: "buzdyk/nest-scout" }));
    expect(main(v).queryByRole("region", { name: /^Token of/ })).toBeNull();
    // The insert sends a change of team_tokens: the list loads the row, which the user can revoke.
    await act(async () => changes.change("team_tokens"));
    expect((await rowsOf(v)).length).toBe(1);
  });

  const hint = unseenHint({ team: "NS", repo: "buzdyk/nest-scout" });
  it.for<{ answer: string; err: Error; text: string }>([
    { answer: "a 500", err: new ApiRequestError(500, { error: "internal" }), text: `Could not make the token: internal. ${hint}` },
    { answer: "a 502", err: new ApiRequestError(502, null), text: `Could not make the token: HTTP 502. ${hint}` },
    {
      answer: "a 201 with a body that does not parse",
      err: new UnreadableBodyError(201, new SyntaxError("Unexpected end of JSON input")),
      text: `Could not make the token: The API answered 201 with a body that the client cannot read as JSON: Unexpected end of JSON input. ${hint}`,
    },
    { answer: "a 409", err: new ApiRequestError(409, { error: "conflict" }), text: "Could not make the token: conflict" },
  ])("a make that fails with $answer shows the full text, with the hint to revoke the new row after a 5xx or an unreadable body", async ({ err, text }, { signal }) => {
    const user = setupUser(signal);
    const createTeamToken = vi.fn(async () => {
      throw err;
    });
    const v = view(fakeClient({ createTeamToken }), "/settings/tokens");
    const form = await main(v).findByRole("form", { name: "New token" });
    await user.type(within(form).getByRole("textbox", { name: "Team key" }), "NS");
    await user.type(within(form).getByRole("textbox", { name: "Repo" }), "buzdyk/nest-scout");
    await user.click(within(form).getByRole("button", { name: "Make token" }));
    const alert = await within(form).findByRole("alert");
    expect(alert.textContent).toBe(text);
  });

  it("takes WT too", async ({ signal }) => {
    const user = setupUser(signal);
    const createTeamToken = vi.fn(async (input: TeamTokenCreate) => ({ ...made, ...input }));
    const v = view(fakeClient({ createTeamToken }), "/settings/tokens");
    const form = await main(v).findByRole("form", { name: "New token" });
    await user.type(within(form).getByRole("textbox", { name: "Team key" }), "WT");
    await user.type(within(form).getByRole("textbox", { name: "Repo" }), "buzdyk/watchtower");
    await user.click(within(form).getByRole("button", { name: "Make token" }));
    expect(await main(v).findByRole("region", { name: "Token of WT for buzdyk/watchtower" })).toBeInTheDocument();
  });

  it("Revoke asks first; a cancel sends nothing, an OK sends DELETE, the row shows Revoked at and its team gets the focus", async ({ signal }) => {
    const user = setupUser(signal);
    const tokens = store([teamToken()]);
    const v = view(fakeClient(tokens), "/settings/tokens");
    const table = await main(v).findByRole("table", { name: "Tokens" });
    const revoke = within(table).getByRole("button", { name: /^Revoke/ });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await user.click(revoke);
    expect(confirm).toHaveBeenCalledWith(REVOKE_CONFIRM);
    expect(REVOKE_CONFIRM).toBe("The runner with this token stops at its next call.");
    expect(tokens.revokeTeamToken).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    await user.click(revoke);
    expect(tokens.revokeTeamToken).toHaveBeenCalledWith(teamToken().id);
    await waitFor(() => expect(within(table).queryByRole("button", { name: /^Revok/ })).toBeNull());
    const row = within(table).getAllByRole("row")[1]!;
    expect(within(row).getByRole("rowheader", { name: "NS" })).toHaveFocus();
    expect(within(row).getAllByRole("time").map((t) => t.getAttribute("dateTime"))).toEqual([teamToken().createdAt, "2026-11-24T10:00:00.000Z"]);
  });

  it("a revoke whose list load lands before the answer still gives the focus to the team of the row", async ({ signal }) => {
    const user = setupUser(signal);
    const tokens = store([teamToken()]);
    let answer = () => {};
    const sent = new Promise<void>((resolve) => (answer = resolve));
    const revokeTeamToken = vi.fn(async (id: string) => {
      const row = await tokens.revokeTeamToken(id);
      await sent;
      return row;
    });
    const v = view(fakeClient({ ...tokens, revokeTeamToken }), "/settings/tokens");
    const table = await main(v).findByRole("table", { name: "Tokens" });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await user.click(within(table).getByRole("button", { name: /^Revoke/ }));
    // The change of the revoke comes first: the load takes the Revoke button away, and the focus is on no element.
    await act(async () => changes.change("team_tokens"));
    await waitFor(() => expect(within(table).queryByRole("button", { name: /^Revok/ })).toBeNull());
    expect(document.activeElement).toBe(document.body);
    await act(async () => answer());
    await waitFor(() => expect(within(table).getByRole("rowheader", { name: "NS" })).toHaveFocus());
  });

  it("names the Revoke button Revoking while the revoke is pending", async ({ signal }) => {
    const user = setupUser(signal);
    const tokens = store([teamToken()]);
    let answer = () => {};
    const sent = new Promise<void>((resolve) => (answer = resolve));
    const revokeTeamToken = vi.fn(async (id: string) => {
      await sent;
      return tokens.revokeTeamToken(id);
    });
    const v = view(fakeClient({ ...tokens, revokeTeamToken }), "/settings/tokens");
    const table = await main(v).findByRole("table", { name: "Tokens" });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await user.click(within(table).getByRole("button", { name: "Revoke the token of NS for buzdyk/nest-scout" }));
    const busy = within(table).getByRole("button", { name: /^Revoking the token of NS/ });
    expect(busy).toBeDisabled();
    expect(busy).toHaveTextContent("Revoking…");
    await act(async () => answer());
    await waitFor(() => expect(within(table).queryByRole("button", { name: /^Revok/ })).toBeNull());
  });

  it("a failed revoke gives the focus back to the Revoke button after the disabled button lost it", async ({ signal }) => {
    const user = setupUser(signal);
    const revokeTeamToken = vi.fn(async () => {
      // A real browser blurs the disabled Revoke button: the focus is on no element.
      (document.activeElement as HTMLElement | null)?.blur();
      throw new ApiRequestError(404, { error: "team token not found" });
    });
    const v = view(fakeClient({ teamTokens: async () => [teamToken()], revokeTeamToken }), "/settings/tokens");
    const table = await main(v).findByRole("table", { name: "Tokens" });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await user.click(within(table).getByRole("button", { name: /^Revoke/ }));
    await within(table).findByRole("alert");
    expect(within(table).getByRole("button", { name: "Revoke the token of NS for buzdyk/nest-scout" })).toHaveFocus();
  });

  it("a revoke does not take the focus from a field that the user moved to while it was pending", async ({ signal }) => {
    const user = setupUser(signal);
    const tokens = store([teamToken()]);
    let answer = () => {};
    const sent = new Promise<void>((resolve) => (answer = resolve));
    const revokeTeamToken = vi.fn(async (id: string) => {
      await sent;
      return tokens.revokeTeamToken(id);
    });
    const v = view(fakeClient({ ...tokens, revokeTeamToken }), "/settings/tokens");
    const table = await main(v).findByRole("table", { name: "Tokens" });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await user.click(within(table).getByRole("button", { name: /^Revoke/ }));
    const team = within(main(v).getByRole("form", { name: "New token" })).getByRole("textbox", { name: "Team key" });
    act(() => team.focus());
    await act(async () => answer());
    await waitFor(() => expect(within(table).queryByRole("button", { name: /^Revok/ })).toBeNull());
    expect(team).toHaveFocus();
  });

  it("shows the error of a failed revoke in the row", async ({ signal }) => {
    const user = setupUser(signal);
    const revokeTeamToken = vi.fn(async () => {
      throw new ApiRequestError(404, { error: "team token not found" });
    });
    const v = view(fakeClient({ teamTokens: async () => [teamToken()], revokeTeamToken }), "/settings/tokens");
    const table = await main(v).findByRole("table", { name: "Tokens" });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await user.click(within(table).getByRole("button", { name: /^Revoke/ }));
    expect(await within(table).findByRole("alert")).toHaveTextContent(/^Could not revoke the token: .*team token not found/);
    expect(within(table).getByRole("button", { name: /^Revoke/ })).toBeEnabled();
  });
});
