import { z } from "zod";
import { Id, IssueKey, Team, Timestamp } from "./base.ts";
import { WakeupReason } from "./wakeups.ts";
import { UsageTotals } from "./usage.ts";
import { HandoffProof, HandoffReview } from "./handoff.ts";
import { BundleName, Effort, RunKind, RunStatus } from "./runs.ts";
import { ExtractionAction } from "./extractions.ts";

// --- Metrics -----------------------------------------------------------------

// The days of GET /metrics/prs with no from.
export const METRICS_DEFAULT_DAYS = 30;

// The query of GET /metrics/prs: the watches of the team with a prMergedAt from from to to, both included. from
// defaults to to - METRICS_DEFAULT_DAYS days, to defaults to now. With a team token and no team, the api uses the
// team of the token.
export const MetricsQuery = z
  .object({ team: Team, from: Timestamp.optional(), to: Timestamp.optional() })
  .refine((q) => q.from === undefined || q.to === undefined || Date.parse(q.from) <= Date.parse(q.to), {
    message: "from is after to",
    path: ["from"],
  });

// The status that ends a turn of a run.
export const TurnEndStatus = z.enum(["waiting", "interrupted", "done", "failed"]);

// A turn of a run: the claim or a change to running starts it, and the next change of status ends it. A chat turn on
// the run (a chat-reply wakeup, or chatBefore with no wakeup) is not a turn. startedAt - queuedAt is the slot wait.
// queuedAt: when the turn could start, not before the end of the turn before it. Turn 1: the createdAt of the run. A
// turn of wakeups: the createdAt of the latest wakeup, or its dueAt when later. Else the statusAt before the turn.
export const MetricsTurn = z.object({
  n: z.number().int().min(1),
  queuedAt: Timestamp,
  startedAt: Timestamp,
  // Null while the turn runs.
  endedAt: Timestamp.nullable(),
  endStatus: TurnEndStatus.nullable(),
  // The reason of the wakeup that started the turn. Null for turn 1, and for a turn with no wakeup.
  wakeupReason: WakeupReason.nullable(),
});

// A run of a merged PR. The times come from the columns of the run: claimedAt is the time of the first turn, and
// endedAt is the statusAt of a done or failed run. resumed: the runner gave a turn wakeup to the agent after the claim
// and before the end (the rule of the feed), so spanMs includes the waits between the turns and is an estimate.
// turns: the turns of the run, in order. Null for a claimed run from before the turn log: such a run keeps the
// estimate of spanMs.
export const MetricsRun = z.object({
  id: Id,
  kind: RunKind,
  status: RunStatus,
  error: z.string().nullable(),
  createdAt: Timestamp,
  claimedAt: Timestamp.nullable(),
  endedAt: Timestamp.nullable(),
  // claimedAt - createdAt. Null with no claim.
  slotWaitMs: z.number().int().nullable(),
  // endedAt - claimedAt. Null with no claim or no end.
  spanMs: z.number().int().nullable(),
  resumed: z.boolean(),
  bundleVersion: z.object({ bundle: BundleName, number: z.number().int().min(1) }).nullable(),
  // The settings version that the turn of the run loaded (Run.settingsVersion). Null for a run from before it, or when
  // the delete of its team removed the version (ADR 0036).
  settingsVersion: z.object({ team: Team, number: z.number().int().min(1) }).nullable(),
  // The runModels entry of the kind of the run in that version. A null model or effort: the run got the default of the
  // SDK, also for a kind with no entry. Null when settingsVersion is null, and for a kind that is not a model kind (ops,
  // review): such a run does not read run_models.
  modelSetting: z.object({ model: z.string().nullable(), effort: Effort.nullable() }).nullable(),
  // The distinct models of the usage rows of the run, in code point order. A model that is not the setting is for
  // example the model of a subagent or of an internal call of the SDK.
  usedModels: z.array(z.string()),
  usage: UsageTotals.nullable(),
  turns: z.array(MetricsTurn).nullable(),
});

const Count = z.number().int().min(0);

// The rework of a merged PR (WT-956). rounds and blockingFindings: the reviews of the repo and the number of the PR, also
// a review from before the current PR URL of the watch. The run counts are of the runs of the watch. questions: the
// questions of the runs, not the rows of record_decision. notTaken: the answers whose option key is not the
// recommendation, a free-text answer too, from the user or the overseer. An answer of the overseer on behalf of the user
// counts in user (ADR 0040). An answer from watchtower, which closes the question of a failed run, is not in notTaken.
export const MetricsRework = z.object({
  rounds: Count,
  blockingFindings: Count,
  // The sums of handoffOutcome over the handoff runs that have one. Null when no handoff run of the PR has a handoffOutcome:
  // a hand-back, a failed run and a run from before handoffOutcome record none, so the counts are not known.
  regrillBlocking: Count.nullable(),
  proofDefects: Count.nullable(),
  handoffRuns: Count,
  // The handoff runs with a handoffOutcome.
  outcomes: Count,
  mergeRuns: Count,
  answerRuns: Count,
  // The handoff runs with handedBack.
  handBacks: Count,
  // recorded: all the extractions of the watch.
  extractions: z.object({ recorded: Count, filed: Count, dropped: Count, fixed: Count }),
  questions: Count,
  notTaken: z.object({ user: Count, overseer: Count }),
});

// A watch with a merged PR, and all its runs other than chat and other than a canceled run (isCanceled), oldest first.
// createdAt: the time of the watch.
export const MetricsPr = z.object({
  watchId: Id,
  issue: IssueKey.nullable(),
  prUrl: z.string(),
  createdAt: Timestamp,
  prOpenedAt: Timestamp.nullable(),
  mergedAt: Timestamp,
  runs: z.array(MetricsRun),
  rework: MetricsRework,
});

// The agreement of Jev with the final decision (GET /metrics/jev). week: the Monday of the UTC week, as YYYY-MM-DD.
// extraction: the hints of the extractions of the team that the user filed, dropped or fixed in the range, by the
// week of decidedAt. Only the decisions of the user count (decidedBy user): an action of Jev, of the overseer, or a
// leftover that the merge filed (ADR 0016) is not in it. Only the newest hint of the extraction counts, for any
// question, so each extraction counts one time. hint: the action with the highest probability of the hint, not its
// answer. final: drop for dropped, fix for fixed, and for filed the start after the filing (scope or dev), else file.
// An unfiled or a fixing extraction, or one with no hint, is not in it.
export const JevExtractionRow = z.object({
  model: z.string(),
  week: z.string(),
  hint: ExtractionAction,
  final: ExtractionAction,
  count: z.number().int().min(1),
});
// The outcome of a handoff run: found when the slice grill of a full review found a blocker, the re-grills found a
// blocker, or the proof showed a defect, else clean. ADR 0031: a full run with a slice-grill blocker is the proxy for a
// blocker that a light review misses.
export const JevOutcome = z.enum(["clean", "found"]);
// handoff: the handoff runs of the watches of the team created in the range, by the week of createdAt, with the Jev
// model of the shape and an outcome. Only a review that Jev picked counts: reviewReason jev or jev-unsure. A run with no
// Jev answer (model null), with a review that a rule forced (size, review-path, hold-path), or with no outcome is not
// in it. Only the size rule gives skim, so no row has the skim review.
export const JevHandoffRow = z.object({
  model: z.string(),
  week: z.string(),
  review: HandoffReview,
  proof: HandoffProof,
  outcome: JevOutcome,
  count: z.number().int().min(1),
});
// The rows of each table: the newest week first, then by the other keys in their order.
export const JevAgreement = z.object({ extraction: z.array(JevExtractionRow), handoff: z.array(JevHandoffRow) });

export type MetricsQuery = z.input<typeof MetricsQuery>;
export type TurnEndStatus = z.infer<typeof TurnEndStatus>;
export type MetricsTurn = z.infer<typeof MetricsTurn>;
export type MetricsRun = z.infer<typeof MetricsRun>;
export type MetricsRework = z.infer<typeof MetricsRework>;
export type MetricsPr = z.infer<typeof MetricsPr>;
export type JevExtractionRow = z.infer<typeof JevExtractionRow>;
export type JevOutcome = z.infer<typeof JevOutcome>;
export type JevHandoffRow = z.infer<typeof JevHandoffRow>;
export type JevAgreement = z.infer<typeof JevAgreement>;
