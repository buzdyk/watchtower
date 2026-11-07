// The topics of GET /events: one for each table of the store. A change event names the table that a
// transaction changed, not its rows. The client loads the data through the routes it uses.
export const CHANGE_TOPICS = [
  "activity",
  "asks",
  "checkout_report",
  "checks",
  "disk_report",
  "draft_docs",
  "drafts",
  "extraction_hints",
  "extractions",
  "finding_answers",
  "finding_verdicts",
  "findings",
  "issue_blockers",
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
  "runner_report",
  "runs",
  "searches",
  "sighting_hints",
  "sightings",
  "suggestions",
  "supervisor_report",
  "wakeups",
  "watches",
] as const;

export type ChangeTopic = (typeof CHANGE_TOPICS)[number];
export type ChangeEvent = { topic: ChangeTopic };

export const isChangeTopic = (value: string): value is ChangeTopic => (CHANGE_TOPICS as readonly string[]).includes(value);
