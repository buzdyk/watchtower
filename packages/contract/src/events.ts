// The topics of GET /events: one for each table of the store. A change event names the table that a
// transaction changed, not its rows. The client loads the data through the routes it uses.
export const CHANGE_TOPICS = [
  "activity",
  "asks",
  "bundle_files",
  "bundle_versions",
  "bundles",
  "chats",
  "checkout_report",
  "checks",
  "disk_report",
  "draft_docs",
  "drafts",
  "exchange_labels",
  "exchanges",
  "extraction_hints",
  "extractions",
  "finding_answers",
  "finding_verdicts",
  "findings",
  "issue_blockers",
  "issue_status_spans",
  "issue_sync",
  "issue_sync_status",
  "issues",
  "messages",
  "questions",
  "releases",
  "replies",
  "reply_rounds",
  "reviews",
  "run_documents",
  "run_stacks",
  "run_turns",
  "run_usage",
  "runner_lease_log",
  "runner_report",
  "runs",
  "searches",
  "sighting_hints",
  "sightings",
  "stacks_report",
  "suggestions",
  "supervisor_report",
  "team_bundles",
  "team_settings_versions",
  "team_tokens",
  "teams",
  "wakeups",
  "watch_prs",
  "watches",
] as const;

export type ChangeTopic = (typeof CHANGE_TOPICS)[number];
export type ChangeEvent = { topic: ChangeTopic };

export const isChangeTopic = (value: string): value is ChangeTopic => (CHANGE_TOPICS as readonly string[]).includes(value);

// The interval of the ping event of GET /events. The ping keeps an idle stream open through a proxy. A client
// that gets no event for two intervals knows that the stream is dead: an EventSource does not see a comment.
export const EVENT_PING_MS = 15_000;
