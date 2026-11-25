import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { ClientProvider } from "../client.tsx";
import { issue } from "../test/fixtures.ts";
import { fakeClient, InTeam } from "../test/render.tsx";
import { IssueHeader } from "./IssueHeader.tsx";

// IssueHeader shows the PR icon link only on the title line, so the type rejects prUrl without
// titleLine. tsc checks these usages. The test does not render them.
describe("IssueHeader props", () => {
  it("accepts prUrl only with titleLine", () => {
    const usages = () => (
      <>
        <IssueHeader issue="WT-1" />
        <IssueHeader issue="WT-1" titleLine prUrl={null} />
        <IssueHeader issue="WT-1" titleLine prUrl="https://github.com/o/r/pull/1" />
        {/* @ts-expect-error prUrl without titleLine does nothing */}
        <IssueHeader issue="WT-1" prUrl="https://github.com/o/r/pull/1" />
      </>
    );
    expect(typeof usages).toBe("function");
  });
});

// underTitle shows directly after the heading, or after the title line with titleLine. The Linear status
// and the children show after it.
describe("IssueHeader underTitle", () => {
  it.each([
    ["with titleLine", true],
    ["without titleLine", false],
  ] as const)("shows underTitle %s directly after the heading, before the Linear status", async (_, titleLine) => {
    const client = fakeClient({ getIssue: async () => issue({ key: "WT-12", title: "Store the agent messages", status: "In Progress" }) });
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <InTeam>
            {titleLine ? (
              <IssueHeader issue="WT-12" titleLine prUrl={null} underTitle={<p>Under the title</p>}>
                <p>The children</p>
              </IssueHeader>
            ) : (
              <IssueHeader issue="WT-12" underTitle={<p>Under the title</p>}>
                <p>The children</p>
              </IssueHeader>
            )}
          </InTeam>
        </MemoryRouter>
      </ClientProvider>,
    );
    const heading = await screen.findByRole("heading", { level: 1, name: /Store the agent messages$/ });
    const status = await screen.findByText((_, el) => el?.tagName === "P" && /^Linear status /.test(el.textContent ?? ""));
    const under = screen.getByText("Under the title");
    // The heading is the first element of the title line, which also holds the copy button.
    const line = heading.parentElement!;
    expect(line).toHaveClass("title-line");
    expect(line.firstElementChild).toBe(heading);
    expect(line.nextElementSibling).toBe(under);
    expect(under.nextElementSibling).toBe(status);
    expect(under.compareDocumentPosition(screen.getByText("The children")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
