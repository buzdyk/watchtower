import { describe, expect, it } from "vitest";
import { checkSpec } from "../src/spec.ts";

const spec = (sections: Record<string, string>) =>
  Object.entries(sections)
    .map(([name, body]) => `## ${name}\n${body}`)
    .join("\n\n");

const good = { What: "Store runs.", Scope: "The API.", "Done when": "Tests pass.", Open: "None." };

describe("checkSpec", () => {
  it("passes a spec with the four sections", () => {
    expect(checkSpec(spec(good))).toEqual([]);
  });

  it("names a missing section", () => {
    const { Scope: _, ...rest } = good;
    expect(checkSpec(spec(rest))).toEqual(['The spec has no "## Scope" section.']);
  });

  it("names each missing section", () => {
    expect(checkSpec("Just text.")).toEqual([
      'The spec has no "## What" section.',
      'The spec has no "## Scope" section.',
      'The spec has no "## Done when" section.',
      'The spec has no "## Open" section.',
    ]);
  });

  it("names an empty section", () => {
    expect(checkSpec(spec({ ...good, Open: "  \n" }))).toEqual(['The "## Open" section is empty.']);
  });

  it("accepts the sections in another order", () => {
    const { What, Scope, "Done when": done, Open } = good;
    expect(checkSpec(spec({ Open, "Done when": done, Scope, What }))).toEqual([]);
  });

  it("allows extra sections and a title", () => {
    expect(checkSpec(`# WT-12\n\n${spec({ ...good, Notes: "More." })}`)).toEqual([]);
  });

  it("allows ### sub-headings inside a section", () => {
    const text = spec({ ...good, Scope: "### API\nA route.\n\n### Web\nA page." });
    expect(checkSpec(text)).toEqual([]);
  });

  it("does not take a ### heading for a section", () => {
    const text = spec({ What: good.What, Scope: good.Scope, Open: "None.\n\n### Done when\nTests pass." });
    expect(checkSpec(text)).toEqual(['The spec has no "## Done when" section.']);
  });
});
