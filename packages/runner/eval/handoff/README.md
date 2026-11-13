# The eval cases of the handoff question

The case set of the Jev handoff call (WT-766, ADR 0031): the question in `src/jev-handoff.json`, which
picks the proof (`shots` or `output`) and the review (`light` or `full`) of a handoff run.

## The cases

`cases.jsonl` holds 20 merged PRs of the watchtower repo, one line for each PR. A line has the state that
the runner sends to Jev: the title and the description of the issue, and the files of the merge with their
added and removed line counts (`git diff --numstat --no-renames <merge>^1 <merge>`). It has no diff and no
file content. `label` is the shape that the PR needed, labeled by hand, and `why` gives the reason.

The labels follow these rules:

- `shots` when a person must see the web app to tell that the change works. Else `output`.
- `light` when the change is small, in one part of the system, with a clear spec. `full` when it is large,
  crosses parts, moves much code, or touches the store, the merge, the infrastructure or a merge hold path.

A PR that touches a merge hold path always gets `full` review from the runner, so its label is `full` too.

## The run

```
pnpm --filter @watchtower/runner eval:handoff run      # asks Jev about cases.jsonl, writes out/results.jsonl
pnpm --filter @watchtower/runner eval:handoff report   # prints the report of out/results.jsonl again
```

`run` reads `JEV_API_TOKEN`. It sends each case to Jev with the request of a run: the title, the
description and the files go through `JevPort.handoff` and the filter of ADR 0015. A failed call
writes a line on stderr, and its case is not in the counts. `out/` is not in git.

## The report

First, one line for each case: the proof label and `pOutput`, the review label and `pLight`, and the
id. `(held)` marks a case that touches a merge hold path.

Then one table for each axis, with one row for each threshold. The cheap value is `output` or
`light`, and a case gets it when its p is at the threshold or over it.

- `output` or `light`: the count of cases that get the cheap value.
- `right`: the count of them that have the cheap value as their label.
- `misses`: the cases that get the cheap value with the safe value as their label: `output` on a
  `shots` case, `light` on a `full` case.
- `held by rule 4` (review only): the `light` misses on a case that touches a merge hold path. Rule 4
  gives them full review, so they are not misses of the run.

A miss costs more than a case that gets the safe value with no need. Pick the lowest threshold of each
axis with no misses. Set `HANDOFF_OUTPUT_THRESHOLD` and `HANDOFF_LIGHT_THRESHOLD` in
`packages/contract/src/schemas.ts` to it, and change rule 3 of
[ADR 0031](../../../../docs/adrs/0031-the-runner-picks-the-shape-of-a-handoff-run.md) to the same values.
The runner and the watch page read the values from the contract. Both start at 0.8. The last line of
the report gives their values.
