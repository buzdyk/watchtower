import type { ChangeTopic } from "@watchtower/contract";

// The tables that each read of the api reads, from the routes of packages/api. A view loads again on a
// change of a table of its reads. A table too many costs a load. A table too few leaves the view old.
export const READS = {
  issues: ["issues", "issue_blockers"],
  issueTitles: ["issues"],
  syncStatus: ["issue_sync_status"],
  // A question waits only while its run is not stopped and its watch is not done (Question.waits).
  questions: ["questions", "runs", "watches"],
  sightings: ["sightings", "sighting_hints", "issues", "issue_blockers"],
  runs: ["runs", "run_stacks", "run_usage"],
  watches: ["watches"],
  chats: ["chats", "runs", "extractions"],
  // GET /chats/:id gives the counts of the extractions of the chat.
  chat: [
    "chats",
    "runs",
    "run_stacks",
    "run_usage",
    "suggestions",
    "searches",
    "messages",
    "wakeups",
    "issues",
    "issue_blockers",
    "extractions",
  ],
  watch: ["watches", "runs", "run_stacks", "run_usage", "suggestions", "searches", "messages", "wakeups", "issues", "issue_blockers"],
  messages: ["messages"],
  // The closed exchanges of the runs of a watch and their labels.
  labels: ["exchanges", "exchange_labels"],
  // GET /watches/:id/path: the watch, the spansReadAt of its issue and the status spans, the PR log, the runs and their
  // turns.
  path: ["watches", "issues", "issue_status_spans", "watch_prs", "runs", "run_turns"],
  // An extraction and an ask give the chat that Chat started about it (startedChatId).
  extractions: ["extractions", "extraction_hints", "wakeups", "chats"],
  allExtractions: ["extractions", "extraction_hints", "wakeups", "chats"],
  asks: ["asks", "watches", "issues", "chats"],
  checks: ["checks"],
  documents: ["run_documents"],
  replyRounds: ["reply_rounds", "replies"],
  // GET /reviews gives the status of the extraction of a filed finding, and its Linear issue once the user files it.
  reviews: ["reviews", "findings", "finding_answers", "finding_verdicts", "extractions"],
  activity: ["activity", "runs"],
  inProgress: ["watches", "issues", "runs", "run_stacks", "run_usage", "questions", "extractions", "messages", "wakeups"],
  done: ["watches", "issues", "runs", "releases", "messages"],
  stacks: ["stacks_report", "runs", "watches"],
  draft: ["drafts", "draft_docs", "issues", "runs", "wakeups", "questions"],
  checkout: ["checkout_report"],
  disk: ["disk_report"],
  runner: ["runner_report"],
  // The slots and the failures read the runs, and the slots the report. The restarts and the gaps read the lease log.
  health: ["runs", "runner_report", "runner_lease_log"],
  ops: ["runs", "run_usage", "supervisor_report"],
  // The list gives each release the summary of its run, and the issue of the extraction of each failed test file.
  releases: ["releases", "runs", "extractions"],
  feed: ["runs", "watches", "chats", "issues", "questions", "extractions", "messages", "releases"],
  bundles: ["bundles", "bundle_versions", "team_bundles"],
  // A version does not change, so the files of a version need no topic: only the list of the versions changes.
  bundleVersions: ["bundle_versions"],
  // The runner settings of a team (ADR 0036). A version does not change, so one version needs no topic.
  settings: ["team_settings_versions"],
  teamTokens: ["team_tokens"],
  teams: ["teams"],
} as const satisfies Record<string, readonly ChangeTopic[]>;

// The topics of a view with these reads.
export const topicsOf = (...reads: (keyof typeof READS)[]): ChangeTopic[] => [...new Set(reads.flatMap((read) => READS[read]))];
