import { fireEvent, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { question, run, watch } from "./fixtures.ts";
import { fakeClient, setupUser, type View, view } from "./render.tsx";

// The helpers of the tests of the watch page, and of its run controls in pages/watch.

// Vitest gives an empty string for a CSS import, so the test reads the file.
export const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");

export type User = ReturnType<typeof setupUser>;

export const card = (v: View, name = "Which store holds agent messages?") => v.getByRole("article", { name });
// The run cards are in the Runs tab.
export const openRuns = async (user: User, v: View) => user.click(await v.findByRole("tab", { name: "Runs" }));
// The controls of the watch are in the Actions tab. The queries in the panel fail while another tab shows.
export const openActions = async (user: User, v: View) => user.click(await v.findByRole("tab", { name: "Actions" }));
export const actions = (v: View) => within(v.getByRole("tabpanel", { name: "Actions" }));
// The questions, the extractions and the asks are in the Inbox tab. The helper waits for the watch to load, then
// selects the tab.
export const openInbox = async (v: View) => {
  await v.findByRole("log", { name: "Messages", hidden: true });
  fireEvent.click(v.getByRole("tab", { name: /^Inbox/ }));
};
export const inbox = (v: View) => within(v.getByRole("tabpanel", { name: /^Inbox/ }));

export const started = run({ status: "running", lastHeartbeatAt: "2026-10-20T09:58:00.000Z", claimedAt: "2026-10-20T09:58:00.000Z" });

export const withRuns = (...runs: ReturnType<typeof run>[]) => ({ ...watch(), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null as string | null, suggestions: [], searches: [], usage: null, runs });

// The messages of watch w1 with the run r1, with these questions.
export function chat(questions: () => Promise<ReturnType<typeof question>[]>, more: Parameters<typeof fakeClient>[0] = {}) {
  const client = fakeClient({ getWatch: async () => withRuns(started), ofRun: questions, ...more });
  const v = view(client, "/wt/watches/w1");
  return { client, v };
}

// The bodies of every rule whose selector ends at the class, also in a media query.
export function rulesOf(className: string) {
  const own = new RegExp(`\\.${className}(?![\\w-])[^\\s>+~]*$`);
  return [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]*)\{([^{}]*)\}/g)]
    .filter(([, selectors = ""]) => selectors.split(",").some((s) => own.test(s.trim())))
    .map(([, , body]) => body);
}
