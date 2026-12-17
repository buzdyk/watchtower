import { render, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { runDocument } from "../test/fixtures.ts";
import { formatRelative } from "../time.ts";
import { DocumentList } from "./Documents.tsx";

// The block on each tab, the loads and the watch that does not load are in WatchPage.test.tsx.
const show = (documents: ReturnType<typeof runDocument>[] | null, error: Error | null = null) =>
  within(render(<DocumentList documents={documents} error={error} />).container);
const block = (v: ReturnType<typeof show>) => within(v.getByRole("region", { name: "Documents" }));
const at = (item: HTMLElement, iso: string) => expect(within(item).getByText(formatRelative(iso))).toHaveAttribute("dateTime", iso);

describe("DocumentList", () => {
  it("lists each document with its title as a link, its action and the time of its last save, newest first", () => {
    const v = show([
      runDocument({ documentId: "d2", title: "Spec", url: "https://linear.app/wt/document/spec-d2", action: "updated", updatedAt: "2026-10-20T11:00:00.000Z" }),
      runDocument({ documentId: "d1", title: "Plan", updatedAt: "2026-10-20T10:05:00.000Z" }),
    ]);
    const [spec, plan] = block(v).getAllByRole("listitem");
    expect(within(spec!).getByRole("link", { name: "Spec" })).toHaveAttribute("href", "https://linear.app/wt/document/spec-d2");
    expect(spec).toHaveTextContent(`Specupdated${formatRelative("2026-10-20T11:00:00.000Z")}`);
    at(spec!, "2026-10-20T11:00:00.000Z");
    expect(within(plan!).getByRole("link", { name: "Plan" })).toHaveAttribute("href", "https://linear.app/wt/document/plan-d1");
    expect(plan).toHaveTextContent(`Plancreated${formatRelative("2026-10-20T10:05:00.000Z")}`);
    at(plan!, "2026-10-20T10:05:00.000Z");
  });

  it("shows a document that two runs saved on one line, with the last save, created when a run created it", () => {
    const v = show([
      runDocument({ runId: "r2", title: "Plan b", url: "https://linear.app/wt/document/plan-b", action: "updated", updatedAt: "2026-10-20T12:00:00.000Z" }),
      runDocument({ runId: "r1", title: "Plan", action: "created", updatedAt: "2026-10-20T10:05:00.000Z" }),
    ]);
    const items = block(v).getAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(within(items[0]!).getByRole("link", { name: "Plan b" })).toHaveAttribute("href", "https://linear.app/wt/document/plan-b");
    expect(items[0]).toHaveTextContent(`Plan bcreated${formatRelative("2026-10-20T12:00:00.000Z")}`);
    at(items[0]!, "2026-10-20T12:00:00.000Z");
  });

  it("shows updated for a document that each run only updated", () => {
    const v = show([
      runDocument({ runId: "r2", action: "updated", updatedAt: "2026-10-20T12:00:00.000Z" }),
      runDocument({ runId: "r1", action: "updated", updatedAt: "2026-10-20T10:05:00.000Z" }),
    ]);
    const items = block(v).getAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent(`Planupdated${formatRelative("2026-10-20T12:00:00.000Z")}`);
    at(items[0]!, "2026-10-20T12:00:00.000Z");
  });

  it("has no Documents block when the watch has no run documents", () => {
    expect(show([]).queryByRole("region", { name: "Documents" })).not.toBeInTheDocument();
  });

  it("shows the error when the documents do not load, and the list when an earlier load gave it", () => {
    expect(show(null, new Error("HTTP 500")).getByText("Could not load the documents: HTTP 500")).toBeInTheDocument();
    const v = show([runDocument()], new Error("HTTP 500"));
    expect(v.queryByText(/Could not load the documents/)).not.toBeInTheDocument();
    expect(block(v).getByRole("link", { name: "Plan" })).toBeInTheDocument();
  });
});
