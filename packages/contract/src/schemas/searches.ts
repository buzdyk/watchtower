import { z } from "zod";
import { Id, Timestamp } from "./base.ts";

// --- Searches ----------------------------------------------------------------

// A search of the web by a run (search_web). It records what the search was asked, the queries it sent and the
// URLs it read, and what it found. A finding holds no text of a page: only the URL, the title and an overview in
// the words of the search agent. Nobody checked a finding.
export const SearchStatus = z.enum(["done", "failed"]);

export const SearchSource = z
  .object({
    url: z.url({ protocol: /^https?$/, error: "an http or https URL" }).max(2_000, { error: "at most 2,000 characters" }),
    title: z.string().max(200),
    overview: z.string().max(600),
  })
  .strict();

// The Jev score of the fetched pages for instructions to an agent (WT-683). It is a warning only: it blocks
// nothing. Null only when the runner has no Jev. model: the model that answered, and max: the highest p of a scored
// page. They are both null when no page got a score: each Jev call failed, or the search fetched no page. flagged:
// the fetched URLs with a p at the threshold of the runner or over it. unscored: the fetched URLs that are not flagged
// and have a text with no score, because its Jev call failed. So no URL is in flagged and in unscored.
export const SearchInjection = z
  .object({
    model: z.string().min(1).max(100).nullable(),
    max: z.number().min(0).max(1).nullable(),
    flagged: z.array(z.string().max(2_000)).max(20),
    unscored: z.array(z.string().max(2_000)).max(20),
  })
  .strict();

const SearchFields = z.object({
  // The run that called search_web.
  runId: Id,
  question: z.string().min(1).max(500),
  status: SearchStatus,
  // Null when failed. Not empty.
  summary: z.string().min(1).max(1_000).nullable(),
  // Each url is in fetched.
  sources: z.array(SearchSource).max(10),
  // The queries of the search tool. Not empty.
  queries: z.array(z.string().min(1).max(300)).max(10),
  // The URLs that the fetch tool read. Not empty.
  fetched: z.array(z.string().min(1).max(2_000)).max(20),
  // Set only when failed. Not empty.
  error: z.string().min(1).max(500).nullable(),
  injection: SearchInjection.nullable(),
});

// The body of POST /searches. The API finds the watch from the run. A key that is not in the schema gets 400, so
// no text of a page goes into the store under another key.
export const RecordSearch = SearchFields.extend({
  injection: SearchFields.shape.injection.default(null),
  // As in CreateQuestion.
  toolCallId: z.string().min(1).optional(),
})
  .strict()
  .refine((s) => s.sources.every((source) => s.fetched.includes(source.url)), {
    message: "each source url is in fetched",
    path: ["sources"],
  })
  .refine((s) => s.injection === null || s.injection.flagged.every((url) => s.fetched.includes(url)), {
    message: "each flagged url is in fetched",
    path: ["injection", "flagged"],
  })
  .refine((s) => s.injection === null || s.injection.unscored.every((url) => s.fetched.includes(url)), {
    message: "each unscored url is in fetched",
    path: ["injection", "unscored"],
  })
  .refine((s) => s.injection === null || !s.injection.unscored.some((url) => s.injection!.flagged.includes(url)), {
    message: "no url is flagged and unscored",
    path: ["injection", "unscored"],
  })
  .refine((s) => s.injection === null || (s.injection.model === null) === (s.injection.max === null), {
    message: "model and max are both null or both set",
    path: ["injection", "max"],
  })
  .refine((s) => s.injection === null || s.injection.max !== null || s.injection.flagged.length === 0, {
    message: "a flagged url needs a score",
    path: ["injection", "flagged"],
  })
  .refine((s) => (s.status === "done" ? s.summary !== null : s.summary === null), {
    message: "a done search has a summary, and a failed search has none",
    path: ["summary"],
  })
  .refine((s) => (s.status === "failed" ? s.error !== null : s.error === null), {
    message: "a failed search has an error, and a done search has none",
    path: ["error"],
  });

export const Search = SearchFields.extend({
  id: Id,
  // The watch or the chat of the row: exactly one of the two is set (ADR 0038).
  watchId: Id.nullable(),
  chatId: Id.nullable(),
  createdAt: Timestamp,
});

// The 400 of a watch with no issue, and of a chat run in a watch.
export const START_A_CHAT = "a watch needs an issue: start a chat at /chats";

export type SearchStatus = z.infer<typeof SearchStatus>;
export type SearchSource = z.infer<typeof SearchSource>;
export type RecordSearch = z.input<typeof RecordSearch>;
export type Search = z.infer<typeof Search>;
export type SearchInjection = z.infer<typeof SearchInjection>;
