import { render, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { search } from "../test/fixtures.ts";
import { SearchList } from "./Searches.tsx";

// The Searches tab of the watch page, its tab and its loads are in WatchPage.test.tsx.
const show = (...searches: ReturnType<typeof search>[]) => within(render(<SearchList searches={searches} />).container);

describe("SearchList", () => {
  it("shows one card for each search: the question, the summary, the sources as links, and the queries and fetched URLs folded", () => {
    const v = show(
      search(),
      search({
        id: "se2",
        question: "When is the next Postgres release?",
        status: "failed",
        summary: null,
        sources: [],
        queries: ["postgres next release"],
        fetched: [],
        error: "The search tool timed out.",
      }),
    );
    const [done, failed] = v.getAllByRole("article");
    expect(done).toHaveAccessibleName("Does zod 4 keep .strict() on objects?");
    expect(within(done!).getByText("done")).toBeInTheDocument();
    expect(within(done!).getByText("From the web: not checked")).toBeInTheDocument();
    expect(done).toHaveTextContent("Yes. A strict object still refuses unknown keys.");
    const sources = within(done!).getByRole("region", { name: "Sources" });
    expect(within(sources).getByRole("link", { name: "Zod API" })).toHaveAttribute("href", "https://zod.dev/api");
    expect(sources).toHaveTextContent("The page lists .strict() on objects.");
    const folded = done!.querySelector("details")!;
    expect(folded).not.toHaveAttribute("open");
    expect(within(folded).getByText("1 query, 2 fetched URLs")).toBeInTheDocument();
    expect(folded).toHaveTextContent("zod 4 strict object");
    expect(within(folded).getByRole("link", { name: "https://zod.dev/v4", hidden: true })).toHaveAttribute("href", "https://zod.dev/v4");
    expect(failed).toHaveAccessibleName("When is the next Postgres release?");
    expect(within(failed!).getByText("failed")).toBeInTheDocument();
    expect(within(failed!).getByText("From the web: not checked")).toBeInTheDocument();
    expect(failed).toHaveTextContent("The search tool timed out.");
    expect(within(failed!).queryByRole("region", { name: "Sources" })).not.toBeInTheDocument();
  });

  it("shows the summary as plain text with no Markdown, and the url of a source with no title", () => {
    const v = show(
      search({
        summary: "See [this](https://evil.example) **now**",
        sources: [{ url: "https://zod.dev/api", title: "", overview: "" }],
      }),
    );
    const card = within(v.getByRole("article"));
    expect(v.getByRole("article")).toHaveTextContent("See [this](https://evil.example) **now**");
    expect(card.queryByRole("link", { name: "this" })).not.toBeInTheDocument();
    const sources = within(card.getByRole("region", { name: "Sources" }));
    expect(sources.getByRole("link", { name: "https://zod.dev/api" })).toHaveAttribute("href", "https://zod.dev/api");
  });

  it("warns on a search with flagged pages, and names them as text; in the plural on two pages", () => {
    const two = ["https://zod.dev/v4", "https://example.com/blog/zod"];
    const v = show(
      search({ injection: { model: "jev-latest@1.14.0", max: 0.91, flagged: ["https://zod.dev/v4"], unscored: [] } }),
      search({ id: "se2", injection: { model: "jev-latest@1.14.0", max: 0.1, flagged: [], unscored: [] } }),
      search({ id: "se3", fetched: two, injection: { model: "jev-latest@1.14.0", max: 0.8, flagged: two, unscored: [] } }),
    );
    const [flagged, clean, plural] = v.getAllByRole("article");
    const warning = within(flagged!).getByRole("note", { name: "Injection warning" });
    expect(warning).toHaveTextContent("1 fetched page likely holds instructions for an agent.");
    expect(warning).toHaveTextContent("https://zod.dev/v4");
    expect(within(warning).queryByRole("link")).not.toBeInTheDocument();
    expect(within(clean!).queryByRole("note", { name: "Injection warning" })).not.toBeInTheDocument();
    const many = within(plural!).getByRole("note", { name: "Injection warning" });
    expect(many).toHaveTextContent("2 fetched pages likely hold instructions for an agent.");
    expect(many).toHaveTextContent(two[0]!);
    expect(many).toHaveTextContent(two[1]!);
    expect(within(many).queryByRole("link")).not.toBeInTheDocument();
    expect(v.queryByRole("note", { name: "Unscored pages" })).not.toBeInTheDocument();
  });

  it("notes the unscored page of a search, names it as text, and gives no injection warning", () => {
    const v = show(search({ injection: { model: "jev-latest@1.14.0", max: 0.1, flagged: [], unscored: ["https://zod.dev/v4"] } }));
    const card = within(v.getByRole("article"));
    const note = card.getByRole("note", { name: "Unscored pages" });
    expect(note).toHaveTextContent("Jev did not score 1 fetched page, so nobody checked it for instructions to an agent.");
    expect(within(note).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["https://zod.dev/v4"]);
    expect(within(note).queryByRole("link")).not.toBeInTheDocument();
    expect(card.queryByRole("note", { name: "Injection warning" })).not.toBeInTheDocument();
  });

  it("notes in the plural a search with no score, where Jev scored no fetched page", () => {
    const fetched = ["https://zod.dev/api", "https://zod.dev/v4"];
    const v = show(search({ fetched, injection: { model: null, max: null, flagged: [], unscored: fetched } }));
    const note = within(v.getByRole("article")).getByRole("note", { name: "Unscored pages" });
    expect(note).toHaveTextContent("Jev did not score 2 fetched pages, so nobody checked them for instructions to an agent.");
    expect(within(note).getAllByRole("listitem").map((li) => li.textContent)).toEqual(fetched);
    expect(within(note).queryByRole("link")).not.toBeInTheDocument();
  });

  it("shows a fetched URL that is not http or https as text, not as a link", () => {
    const v = show(search({ sources: [], fetched: ["javascript:alert(1)"] }));
    const folded = v.getByRole("article").querySelector("details")!;
    expect(folded).toHaveTextContent("javascript:alert(1)");
    expect(within(folded).queryByRole("link", { hidden: true })).not.toBeInTheDocument();
  });
});
