import { describe, expect, it } from "vitest";
import type { Entry } from "../../components/chat/entries.ts";
import { message, question, run } from "../../test/fixtures.ts";
import { fakeClient } from "../../test/render.tsx";
import { loadEntries } from "./watch-data.ts";

const ids = (entries: Entry[]) =>
  entries.map((e) => (e.kind === "prompt" ? `prompt ${e.run.id}` : e.kind === "message" ? e.message.id : e.kind === "question" ? e.question.id : e.suggestion.id));

describe("loadEntries", () => {
  it("puts the prompts of the runs, the messages of the user and of all runs in one timeline, newest first", async () => {
    const first = run({ prompt: "Look into the runner logs.", createdAt: "2026-10-20T10:00:00.000Z" });
    const second = run({ id: "r2", createdAt: "2026-10-20T10:10:00.000Z" });
    const messages = [
      message({ id: "m3", runId: "r2", text: "Second run.", createdAt: "2026-10-20T10:11:00.000Z" }),
      message({ id: "m1", text: "First run.", createdAt: "2026-10-20T10:01:00.000Z" }),
      message({ id: "m2", author: "user", runId: null, text: "Go on.", createdAt: "2026-10-20T10:05:00.000Z" }),
    ];
    const loaded = await loadEntries(fakeClient(), { runs: [first, second], suggestions: [], messages, questions: false }, () => null);
    // The second run has no prompt, so it has no entry.
    expect(ids(loaded.entries)).toEqual(["m3", "m2", "m1", "prompt r1"]);
    expect(loaded).toMatchObject({ facts: null, factsFailed: false });
  });

  it.each([
    [true, ["q1", "prompt r1"]],
    [false, ["prompt r1"]],
  ])("with questions %s, reads the questions of each run", async (questions, expected) => {
    const client = fakeClient({ ofRun: async () => [question({ createdAt: "2026-10-20T10:02:00.000Z" })] });
    const loaded = await loadEntries(client, { runs: [run({ prompt: "Go." })], suggestions: [], messages: [], questions }, () => null);
    expect(ids(loaded.entries)).toEqual(expected);
    expect(client.questions.list).toHaveBeenCalledTimes(questions ? 1 : 0);
  });
});
