import type { Exchange, ExchangeLabel, Message, Run, Suggestion, WatchWithRuns } from "@watchtower/contract";
import type { WebClient } from "../../client.tsx";
import { entryAt, type Entry } from "../../components/chat/entries.ts";
import { loadPickFacts, type PickFacts } from "../Suggestions.tsx";

// facts: for the rows of the suggestions. Null when the watch has no suggestion, or no load gave facts for each
// key of the rows. A failed load keeps the last facts when they have each key. factsFailed: the last load of the
// facts failed. Only a watch with a suggestion loads them. watchLoad: the number of the load that gave the watch.
export type Chat = { watch: WatchWithRuns; entries: Entry[]; facts: PickFacts | null; factsFailed: boolean; watchLoad: number };

// The closed exchanges of the runs, and their labels.
export async function loadExchanges(client: WebClient, runIds: string[]): Promise<{ exchanges: Exchange[]; labels: ExchangeLabel[] }> {
  const perRun = await Promise.all(runIds.map((id) => Promise.all([client.runs.exchanges(id), client.runs.labels(id)])));
  return { exchanges: perRun.flatMap(([e]) => e), labels: perRun.flatMap(([, l]) => l) };
}

// The entries and the facts of the suggestions of a watch or a chat: the prompts of its runs, the questions of each run
// when questions is true, its messages and its suggestions. Newest first.
export async function loadEntries(
  client: WebClient,
  { runs, suggestions, messages, questions }: { runs: Run[]; suggestions: Suggestion[]; messages: Message[]; questions: boolean },
  last: () => PickFacts | null,
): Promise<{ entries: Entry[]; facts: PickFacts | null; factsFailed: boolean }> {
  const keys = suggestedKeys(suggestions);
  const [perRun, loaded] = await Promise.all([
    Promise.all(runs.map((run) => (questions ? runEntries(client, run) : promptEntry(run)))),
    suggestions.length ? loadPickFacts(client, keys).catch(() => undefined) : null,
  ]);
  const facts = loaded === undefined ? kept(last(), keys) : loaded;
  const entries: Entry[] = [
    ...perRun.flat(),
    ...messages.map((message) => ({ kind: "message" as const, message })),
    ...suggestions.map((suggestion) => ({ kind: "suggestion" as const, suggestion })),
  ];
  // Newest first. The reverse of the oldest-first sort keeps entries with the same time in reverse order too.
  return { entries: entries.toSorted((a, b) => entryAt(a).localeCompare(entryAt(b))).reverse(), facts, factsFailed: loaded === undefined };
}

// last: the facts of the page. A failed load of the facts keeps them only when they have each key of the rows. The
// facts of a load have only the issues of its keys, so they do not tell about a key of a new list.
export async function loadChat(
  client: WebClient,
  watchId: string,
  last: () => PickFacts | null,
): Promise<Omit<Chat, "watchLoad">> {
  const [watch, messages] = await Promise.all([client.watches.get(watchId), client.watches.messages(watchId)]);
  return { watch, ...(await loadEntries(client, { runs: watch.runs, suggestions: watch.suggestions, messages, questions: true }, last)) };
}

function kept(last: PickFacts | null, keys: string[]): PickFacts | null {
  return last && keys.every((key) => last.keys.has(key)) ? last : null;
}

// The keys of the rows of all the lists, each key once.
function suggestedKeys(suggestions: Suggestion[]): string[] {
  return [...new Set(suggestions.flatMap((s) => s.items.map((item) => item.issue)))];
}

const promptEntry = (run: Run): Entry[] => (run.prompt.trim() ? [{ kind: "prompt", run }] : []);

async function runEntries(client: WebClient, run: Run): Promise<Entry[]> {
  const prompt = promptEntry(run);
  // The API takes a question for a run in any status, so a run that did not start also gets the read.
  const questions = await client.questions.list({ runId: run.id });
  return [...prompt, ...questions.map((question) => ({ kind: "question" as const, question }))];
}
