import { render, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { mockClipboard } from "../test/clipboard.ts";
import { setupUser } from "../test/render.tsx";
import { MergeVerdict } from "./MergeVerdict.tsx";

// The block on each tab of the watch page is in WatchPage.test.tsx.
type Props = Parameters<typeof MergeVerdict>[0];
const pr = "https://github.com/buzdyk/watchtower/pull/9";
const at = "2026-10-31T10:00:00.000Z";
const verdictOf = (decision: "merge" | "wait" | "hold", why: string[]) => ({ decision, reasons: why, headSha: "c".repeat(40), at });
const watchOf = (decision: "merge" | "wait" | "hold", why: string[], over: Partial<Props["watch"]> = {}): Props["watch"] => ({
  prUrl: pr,
  prMergedAt: null,
  doneAt: null,
  mergeVerdict: verdictOf(decision, why),
  ...over,
});
function show(watch: Props["watch"], running = false) {
  const tree = (w: Props["watch"]) => <MergeVerdict watch={w} running={running} />;
  const r = render(tree(watch));
  return { v: within(r.container), rerender: (w: Props["watch"]) => r.rerender(tree(w)) };
}
const sectionOf = (v: ReturnType<typeof show>["v"]) => v.getByRole("region", { name: "Merge verdict" });

describe("MergeVerdict", () => {
  it("shows a wait with its reason and a merge with no reasons", () => {
    const { v, rerender } = show(watchOf("wait", ["checks pending: test"]));
    expect(within(sectionOf(v)).getByText("wait")).toBeInTheDocument();
    expect(within(sectionOf(v)).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["checks pending: test"]);
    rerender(watchOf("merge", []));
    expect(within(sectionOf(v)).getAllByRole("status")[0]).toHaveTextContent("Merge verdict merge at ccccccc");
    expect(within(sectionOf(v)).queryByRole("list")).not.toBeInTheDocument();
  });

  const covers = "b2d3e0a4".padEnd(40, "1");
  const head = "071ebcd7".padEnd(40, "2");

  it("shows each SHA of a reason short, with a link to the commit, and the range with a link to the compare view", () => {
    const { v } = show(watchOf("hold", [`pushed after review: ${covers} → ${head}`, `the merge failed: the head is not ${head}`]));
    const [pushed, failed] = within(sectionOf(v)).getAllByRole("listitem");
    expect(pushed).toHaveTextContent(/^pushed after review: b2d3e0a → 071ebcd$/);
    const repo = "https://github.com/buzdyk/watchtower";
    expect(within(pushed!).getByRole("link", { name: "Commit b2d3e0a" })).toHaveAttribute("href", `${repo}/commit/${covers}`);
    expect(within(pushed!).getByRole("link", { name: "Commit 071ebcd" })).toHaveAttribute("href", `${repo}/commit/${head}`);
    // Two dots: the compare view gives the change from the reviewed head to the PR head, also after a force push.
    expect(within(pushed!).getByRole("link", { name: "Compare b2d3e0a with 071ebcd" })).toHaveAttribute("href", `${repo}/compare/${covers}..${head}`);
    expect(within(pushed!).getByText("b2d3e0a")).toHaveAttribute("title", covers);
    expect(failed).toHaveTextContent(/^the merge failed: the head is not 071ebcd$/);
    expect(within(failed!).getByRole("link", { name: "Commit 071ebcd" })).toHaveAttribute("href", `${repo}/commit/${head}`);
  });

  it("shows each SHA of a reason short, with no links, for a PR that is not on GitHub", () => {
    const { v } = show(watchOf("hold", [`pushed after review: ${covers} → ${head}`], { prUrl: "https://gitlab.example.com/acme/product/-/merge_requests/9" }));
    const [pushed] = within(sectionOf(v)).getAllByRole("listitem");
    expect(pushed).toHaveTextContent(/^pushed after review: b2d3e0a → 071ebcd$/);
    expect(within(pushed!).queryAllByRole("link")).toEqual([]);
    expect(within(pushed!).getByText("071ebcd")).toHaveAttribute("title", head);
  });

  // The copy button is outside the live region, so a copy does not change the text of the verdict.
  it("copies the full head SHA of the verdict", async ({ signal }) => {
    const user = setupUser(signal);
    const writeText = mockClipboard();
    const { v } = show(watchOf("hold", ["checks failed: test (failure)"]));
    const section = within(sectionOf(v));
    expect(section.getByText("ccccccc")).toHaveAttribute("title", "c".repeat(40));
    await user.click(section.getByRole("button", { name: "Copy SHA" }));
    expect(writeText).toHaveBeenCalledWith("c".repeat(40));
    const [verdict, copied] = section.getAllByRole("status");
    expect(copied).toHaveTextContent("Copied");
    expect(verdict).toHaveTextContent(/^Merge verdict hold at ccccccc$/);
    expect(verdict).not.toHaveTextContent("Copied");
  });

  it("says that the check waits for the end of an active run", () => {
    const { v } = show(watchOf("merge", []), true);
    expect(sectionOf(v)).toHaveTextContent("A run is active. The runner checks the PR again when the run ends.");
    expect(sectionOf(v)).not.toHaveTextContent("The runner merges the PR.");
  });

  it.each([
    ["no verdict", { mergeVerdict: null }],
    ["a merged PR", { prMergedAt: at }],
    ["a done watch", { doneAt: at }],
  ])("shows no verdict for %s", (_, over) => {
    const { v } = show(watchOf("hold", ["x"], over));
    expect(v.queryByRole("region", { name: "Merge verdict" })).not.toBeInTheDocument();
  });
});
