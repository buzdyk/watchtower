import { render, within } from "@testing-library/react";
import type { Question } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { watchAdditions, watchChanges } from "../../test/a11y.ts";
import { message, question } from "../../test/fixtures.ts";
import { ChatNews } from "./ChatNews.tsx";
import type { Entry } from "./entries.ts";

// The status after a first load of the entries. next: the status after a load with other entries. A load makes new
// entries, so next gets copies.
function news(first: Entry[], noWait?: (q: Question) => string) {
  const { container, rerender } = render(<ChatNews entries={first} noWait={noWait} />);
  const status = within(container).getByRole("status", { name: "New messages" });
  return { status, next: (entries: Entry[]) => rerender(<ChatNews entries={entries.map((e) => ({ ...e }))} noWait={noWait} />) };
}

const said = (m: ReturnType<typeof message>): Entry => ({ kind: "message", message: m });
const asked = (q: ReturnType<typeof question>): Entry => ({ kind: "question", question: q });

describe("the announcement of new messages", () => {
  it("announces nothing before the first load", () => {
    const { container } = render(<ChatNews entries={undefined} />);
    expect(within(container).getByRole("status", { name: "New messages" })).toBeEmptyDOMElement();
  });

  it("announces a new agent message of a load once, and nothing when a load changes nothing", () => {
    const first = [said(message())];
    const { status, next } = news(first);
    // The first load announces nothing.
    expect(status).toBeEmptyDOMElement();

    const second = [said(message({ id: "m2", text: "## Done\n\nThe tests pass.", createdAt: "2026-10-20T10:05:00.000Z" })), ...first];
    next(second);
    expect(status).toHaveTextContent(/^Agent: Done$/);

    const changed = watchChanges(status);
    next(second);
    expect(changed()).toBe(0);
  });

  it("announces a new open question, and not a message of the user", () => {
    const first = [said(message())];
    const { status, next } = news(first);
    next([
      asked(question({ createdAt: "2026-10-20T10:02:00.000Z" })),
      said(message({ id: "m2", author: "user", text: "Go on.", createdAt: "2026-10-20T10:01:00.000Z" })),
      ...first,
    ]);
    expect(status).toHaveTextContent(/^Question: Which store holds agent messages\?$/);
  });

  it("announces the new messages of a load oldest first, each with the name of its author", () => {
    const first = [said(message())];
    const { status, next } = news(first);
    next([
      said(message({ id: "m3", text: "B", subagent: { id: "a1", label: "Explore" }, createdAt: "2026-10-20T10:06:00.000Z" })),
      said(message({ id: "m2", text: "A", createdAt: "2026-10-20T10:05:00.000Z" })),
      ...first,
    ]);
    expect(status).toHaveTextContent(/^Agent: A Explore: B$/);
  });

  it("clears the status, and announces nothing, when a load closes the new question", () => {
    const first = [said(message())];
    const { status, next } = news(first);
    next([asked(question({ createdAt: "2026-10-20T10:02:00.000Z" })), ...first]);
    expect(status).toHaveTextContent(/^Question: Which store holds agent messages\?$/);

    const added = watchAdditions(status);
    const answer = { optionKey: "sqlite", text: null, answeredBy: "user" as const, answeredAt: "2026-10-20T10:03:00.000Z", via: null };
    next([asked(question({ createdAt: "2026-10-20T10:02:00.000Z", status: "answered", answer })), ...first]);
    expect(status).toBeEmptyDOMElement();
    expect(added()).toBe(0);
  });

  it("with noWait, reads the text in place of the answer form when a load makes an open question one that does not wait", () => {
    const { status, next } = news([asked(question())], () => "The run stopped: no answer is needed.");
    next([asked(question({ waits: false }))]);
    expect(status).toHaveTextContent(/^The run stopped: no answer is needed\. Question: Which store holds agent messages\?$/);
  });
});
