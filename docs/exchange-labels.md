# Exchange labels

A label tells what happened after an exchange (WT-401). An exchange is one user input to a run and the agent turn that answers it (WT-399). The evals page (WT-402) compares the labels with the probabilities of Jev. No label uses Jev.

## Sources

| Source | Value | When |
| -- | -- | -- |
| `mark` | `right` or `missed` | The user marks the agent turn in the Messages tab of a watch. |
| `finding` | `missed` | An author answers a review finding with triage `fix`. |

A finding label goes on the latest closed exchange of the watch of the author run that obeys all these rules:

- The exchange ended before the reviewer made the finding.
- One of its `facts.commits` has the path of the finding in its `files`.
- That commit is not a merge of the base: the match skips a commit whose subject starts with `Merge `. A merge with a custom subject still counts.

An exchange with `facts.commits` null is not known: it can be the exchange that changed the file. An unknown exchange newer than the first match stops the search, and the answer writes no label. An unknown exchange older than a match does not matter. When no exchange matches, the answer writes no label. An answer `answer` or `file` writes no label.

## Rules

- Each exchange has at most one mark. A new mark replaces the value and the `createdAt` of the old mark.
- Each finding has at most one label. A second `fix` answer writes no second label.
- The labels stay after the retention of the activity, as the exchanges do.
- A put back that reopens a closed exchange keeps its labels. A later close keeps them too.
- A drop of an exchange (a change to `queued`, a put back) deletes its labels: the foreign key on `exchanges` has `ON DELETE CASCADE`.

## Routes

| Route | Body | Answer |
| -- | -- | -- |
| `PUT /exchanges/:id/mark` | `PutMark`: `{ value }` | 200 `ExchangeLabel`. 404 for an unknown exchange. 409 for an open exchange (`endedAt` null) |
| `DELETE /exchanges/:id/mark` | | 204, also when the exchange has no mark. 404 for an unknown exchange |
| `GET /runs/:id/labels` | | 200 `ExchangeLabel[]`, by `createdAt`. 404 for an unknown run |

The client calls are `exchanges.putMark`, `exchanges.clearMark` and `runs.labels`. A team token acts only on an exchange of the team of its run ([team-tokens.md](team-tokens.md#the-team-of-a-row)).

## The mark control

The watch page loads the closed exchanges and the labels of its runs. The Messages tab shows a mark control after the last main-agent message of the run with `createdAt` in (`startedAt`, `endedAt`] of each closed exchange. The control has two toggle buttons: Check (`right`) and X (`missed`). A press on the other value puts it. A press on the current value clears the mark.

A turn that has not ended has no closed exchange, so it has no control. A closed exchange with no main-agent message in its time has no control. A subagent message has no control. A note of the runner (`Message.note`) has no control: the control goes after the last reply of the agent, as the reply of the exchange leaves the notes out. The chat page uses the same log, but shows no control.
