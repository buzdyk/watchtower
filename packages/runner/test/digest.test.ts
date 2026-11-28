import type { DigestItem } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { CUT_LONG, CUT_SHORT, DIGEST_HEADING, DIGEST_MAX, DIGEST_NOTE, cut, digestLine, digestSection, withDigest } from "../src/digest.ts";

const HEAD = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
const RUN = { id: "1a2b3c4d-0000-4000-8000-000000000000", kind: "merge" as const };
const AT = "2026-11-15T14:02:00.000Z";

const answer = (over: Partial<Extract<DigestItem, { kind: "answer" }>> = {}): DigestItem => ({
  kind: "answer", at: AT, run: RUN, head: HEAD, question: "Take unscoped?", option: "unscoped", text: "take unscoped", answeredBy: "user", via: "overseer", ...over,
});
const decision = (over: Partial<Extract<DigestItem, { kind: "decision" }>> = {}): DigestItem => ({
  kind: "decision", at: AT, run: RUN, head: HEAD, question: "Which store?", pick: "Postgres", reason: "The api has it.", ...over,
});
const message = (over: Partial<Extract<DigestItem, { kind: "message" }>> = {}): DigestItem => ({
  kind: "message", at: AT, run: RUN, head: HEAD, text: "Keep the old route.", writer: "user", ...over,
});
const runEnd = (over: Partial<Extract<DigestItem, { kind: "run-end" }>> = {}): DigestItem => ({
  kind: "run-end", at: AT, run: { id: "5e6f7a8b-0000-4000-8000-000000000000", kind: "dev" }, head: HEAD, status: "done", text: "Opened the PR.", ...over,
});
const handBack = (over: Partial<Extract<DigestItem, { kind: "hand-back" }>> = {}): DigestItem => ({
  kind: "hand-back", at: AT, run: RUN, head: null, reason: "underscoped", gap: "The spec has no route.", ...over,
});

describe("digestLine", () => {
  it("gives an answer with the time, the run, the head, the option, the writer and the text", () => {
    expect(digestLine(answer())).toBe(
      '- 2026-11-15 14:02, merge run 1a2b3c4 at head 9f8e7d6: question "Take unscoped?". Answer: unscoped (user, via overseer): "take unscoped".',
    );
  });

  it("gives a text answer with no option, and an option with no text", () => {
    expect(digestLine(answer({ option: null, via: null }))).toBe(
      '- 2026-11-15 14:02, merge run 1a2b3c4 at head 9f8e7d6: question "Take unscoped?". Answer (user): "take unscoped".',
    );
    expect(digestLine(answer({ text: null }))).toBe(
      '- 2026-11-15 14:02, merge run 1a2b3c4 at head 9f8e7d6: question "Take unscoped?". Answer: unscoped (user, via overseer).',
    );
  });

  it("gives a decision with its pick and reason", () => {
    expect(digestLine(decision())).toBe(
      '- 2026-11-15 14:02, merge run 1a2b3c4 at head 9f8e7d6: decision on "Which store?": Postgres. Reason: "The api has it.".',
    );
  });

  it("gives a message with its writer, and no run or head when it has none", () => {
    expect(digestLine(message({ run: null, head: null, writer: "overseer" }))).toBe(
      '- 2026-11-15 14:02: message of the overseer: "Keep the old route.".',
    );
  });

  it("gives a run end with its status and last message, or with no message", () => {
    expect(digestLine(runEnd())).toBe('- 2026-11-15 14:02, dev run 5e6f7a8 at head 9f8e7d6: the run ended done. Last message: "Opened the PR.".');
    expect(digestLine(runEnd({ status: "failed", text: null }))).toBe("- 2026-11-15 14:02, dev run 5e6f7a8 at head 9f8e7d6: the run ended failed.");
  });

  it("gives a hand back with its reason and gap, and no head when it has none", () => {
    expect(digestLine(handBack())).toBe('- 2026-11-15 14:02, merge run 1a2b3c4: hand back to Scoping (underscoped): "The spec has no route.".');
    expect(digestLine(handBack({ reason: null }))).toBe('- 2026-11-15 14:02, merge run 1a2b3c4: hand back to Scoping: "The spec has no route.".');
  });

  it("names a run of no kind", () => {
    expect(digestLine(decision({ run: { id: RUN.id, kind: null } }))).toContain("unknown run 1a2b3c4");
  });

  it("puts a text of many lines on one line", () => {
    expect(digestLine(message({ text: "one\n\ntwo  three" }))).toContain('"one two three"');
  });
});

describe("the cuts", () => {
  const long = (n: number) => "x".repeat(n);
  const cutAt = (n: number) => `"${long(n)}…"`;

  it("keeps a text at the limit and cuts a longer one", () => {
    expect(cut(long(CUT_SHORT), CUT_SHORT)).toBe(long(CUT_SHORT));
    expect(cut(long(CUT_SHORT + 1), CUT_SHORT)).toBe(`${long(CUT_SHORT)}…`);
  });

  it("cuts a question and a run end at 300 characters", () => {
    expect(CUT_SHORT).toBe(300);
    expect(digestLine(answer({ question: long(400) }))).toContain(`question ${cutAt(300)}.`);
    expect(digestLine(decision({ question: long(400) }))).toContain(`decision on ${cutAt(300)}:`);
    expect(digestLine(runEnd({ text: long(400) }))).toContain(`Last message: ${cutAt(300)}.`);
  });

  it("cuts an answer text, a reason, a gap and a message at 500 characters", () => {
    expect(CUT_LONG).toBe(500);
    expect(digestLine(answer({ text: long(600) }))).toContain(`: ${cutAt(500)}.`);
    expect(digestLine(decision({ reason: long(600) }))).toContain(`Reason: ${cutAt(500)}.`);
    expect(digestLine(handBack({ gap: long(600) }))).toContain(`: ${cutAt(500)}.`);
    expect(digestLine(message({ text: long(600) }))).toContain(`: ${cutAt(500)}.`);
  });
});

describe("digestSection", () => {
  const all = [answer(), decision(), message(), runEnd(), handBack()];

  it("starts with the heading and the note, then one line for each item, oldest first", () => {
    expect(digestSection("dev", all)).toBe([DIGEST_HEADING, "", DIGEST_NOTE, "", ...all.map(digestLine)].join("\n"));
  });

  it("says in the note that an item can be stale and that an answered question is not asked again", () => {
    expect(DIGEST_NOTE).toContain("earlier runs");
    expect(DIGEST_NOTE).toContain("current HEAD can be stale");
    expect(DIGEST_NOTE).toContain("Do not ask again a question that has an answer here, unless the code changed it.");
  });

  for (const kind of ["scoping", "dev", "merge", "answer"] as const) {
    it(`gives a ${kind} run the whole digest`, () => {
      expect(digestSection(kind, all)).toBe(digestSection("dev", all));
    });
  }

  it("gives a handoff run no run-end items", () => {
    const section = digestSection("handoff", all)!;
    expect(section).toBe([DIGEST_HEADING, "", DIGEST_NOTE, "", ...all.filter((i) => i.kind !== "run-end").map(digestLine)].join("\n"));
  });

  it("gives no section to a handoff run whose digest has only run ends", () => {
    expect(digestSection("handoff", [runEnd()])).toBeNull();
  });

  for (const kind of ["chat", "ops", "check", "review"] as const) {
    it(`gives a ${kind} run no section`, () => {
      expect(digestSection(kind, all)).toBeNull();
    });
  }

  it("gives no section for no items", () => {
    expect(digestSection("merge", [])).toBeNull();
  });

  describe("the cap", () => {
    const long = (n: number) => `${n} ${"y".repeat(480)}`;
    // Each line is about 560 characters: the cap keeps about 13 of them.
    const messages = (from: number, count: number) => Array.from({ length: count }, (_, i) => message({ text: long(from + i) }));
    const ends = (from: number, count: number) => Array.from({ length: count }, (_, i) => runEnd({ text: `end ${from + i} ${"z".repeat(280)}` }));

    // Messages whose section is exactly `size` characters: each text grows by one character for each character of the
    // section, up to the cut.
    const sized = (size: number) => {
      const texts = Array.from({ length: 20 }, (_, i) => `${i}`);
      let gap = size - digestSection("merge", texts.map((text) => message({ text })))!.length;
      for (let i = 0; gap > 0; i++) {
        const add = Math.min(gap, CUT_LONG - texts[i]!.length);
        texts[i] += "y".repeat(add);
        gap -= add;
      }
      return texts.map((text) => message({ text }));
    };

    it("keeps a section of exactly the cap as it is", () => {
      const section = digestSection("merge", sized(DIGEST_MAX))!;
      expect(section.length).toBe(DIGEST_MAX);
      expect(section).not.toContain("dropped");
    });

    it("drops one item from a section one character over the cap", () => {
      const section = digestSection("merge", sized(DIGEST_MAX + 1))!;
      expect(section.length).toBeLessThanOrEqual(DIGEST_MAX);
      expect(section.split("\n").filter((l) => l.includes("dropped"))).toEqual([
        `1 older item dropped to keep this section under ${DIGEST_MAX} characters.`,
      ]);
    });

    it("drops the oldest run ends first, then the oldest other items, and names the count in one line", () => {
      // 16 messages, with a run end after each of the first 4: the messages alone are over the cap.
      const items = Array.from({ length: 16 }, (_, i) => [messages(i, 1)[0]!, ...(i < 4 ? ends(i, 1) : [])]).flat();
      const section = digestSection("merge", items)!;
      expect(section.length).toBeLessThanOrEqual(DIGEST_MAX);
      const kept = section.split("\n").filter((l) => l.startsWith("- "));
      // Each run end dropped, and the messages that stay are the newest.
      expect(kept.filter((l) => l.includes("the run ended"))).toEqual([]);
      const keptMessages = kept.map((l) => Number(/"(\d+) /.exec(l)![1]));
      expect(keptMessages.length).toBeGreaterThan(0);
      expect(keptMessages.length).toBeLessThan(16);
      expect(keptMessages).toEqual(Array.from({ length: keptMessages.length }, (_, i) => 16 - keptMessages.length + i));
      const dropped = 20 - kept.length;
      expect(section.split("\n").filter((l) => l.includes("dropped"))).toEqual([
        `${dropped} older items dropped to keep this section under ${DIGEST_MAX} characters.`,
      ]);
    });

    it("drops the oldest run ends first, and the newest run ends stay while that is enough", () => {
      const items = [...ends(0, 10), ...messages(0, 8)];
      const section = digestSection("dev", items)!;
      const kept = section.split("\n").filter((l) => l.startsWith("- "));
      const keptEnds = kept.filter((l) => l.includes("the run ended")).map((l) => Number(/end (\d+)/.exec(l)![1]));
      expect(keptEnds.length).toBeGreaterThan(0);
      expect(keptEnds).toEqual(Array.from({ length: keptEnds.length }, (_, i) => 10 - keptEnds.length + i));
    });

    it("drops only run ends while that is enough", () => {
      const items = [...ends(0, 10), ...messages(0, 8)];
      const section = digestSection("dev", items)!;
      expect(section.length).toBeLessThanOrEqual(DIGEST_MAX);
      const kept = section.split("\n").filter((l) => l.startsWith("- "));
      expect(kept.filter((l) => l.includes("message of"))).toHaveLength(8);
      expect(kept.filter((l) => l.includes("the run ended")).length).toBeLessThan(10);
    });
  });
});

describe("withDigest", () => {
  it("puts the section after the prompt, and leaves the prompt as it is with no section", () => {
    expect(withDigest("steps", "section")).toBe("steps\n\nsection");
    expect(withDigest("steps", null)).toBe("steps");
  });
});
