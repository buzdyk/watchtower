# The eval cases of the handoff question

The case set of the Jev handoff call (WT-766, ADR 0031): the question in `src/jev-handoff.json`, which
picks the proof (`shots` or `output`) and the review (`light` or `full`) of a handoff run.

## The cases

`cases.jsonl` is not in the repo: the cases come with WT-846, and until then `run` has no case file. The
file holds merged PRs of the watchtower repo, one line for each PR. A line has the state that
the runner sends to Jev: the title and the description of the issue, and the files of the merge with their
added and removed line counts (`git diff --numstat --no-renames <merge>^1 <merge>`). It has no diff and no
file content. `label` is the shape that the PR needed, labeled by hand, and `why` gives the reason. The run
marks the test files with the `testPaths` of the default settings, as a run marks them with the settings of
its team.

The cases of the old state gave Jev no test files, so they are not in the repo.

The labels follow these rules:

- `shots` when a person must see the web app to tell that the change works. Else `output`.
- `light` when the change is small, in one part of the system, with a clear spec. `full` when it is large,
  crosses parts, moves much code, or touches the store, the merge or the infrastructure.

A PR that touches a full review path (`fullReviewPaths` of the settings) always gets `full` review from
the runner, so its label is `full` too.

## The run

```
pnpm --filter @watchtower/runner eval:handoff run      # asks Jev about cases.jsonl, writes out/results.jsonl
pnpm --filter @watchtower/runner eval:handoff report   # prints the report of out/results.jsonl again
```

`cases.jsonl` is not in the repo: the cases come with WT-846. Until then, `run` stops with
"No case file: the cases come with WT-846."

`run` reads `JEV_API_TOKEN`. It sends each case to Jev with the request of a run: the title, the
description and the files go through `JevPort.handoff` and the filter of ADR 0015. A failed call
writes a line on stderr, and its case is not in the counts. `out/` is not in git.

## The report

First, one line for each case: the proof label and `pOutput`, the review label and `pLight`, and the
id. `(held)` marks a case that touches a full review path of the default settings.

Then the Jev models that answered, and one table for each axis, with one row for each threshold from
0.4 to 0.9 in steps of 0.05. The cheap value is `output` or `light`, and a case gets it when its p is
at the threshold or over it.

- `output` or `light`: the count of cases that get the cheap value.
- `right`: the count of them that have the cheap value as their label.
- `misses`: the cases that get the cheap value with the safe value as their label: `output` on a
  `shots` case, `light` on a `full` case.
- `held by rule 4` (review only): the `light` misses on a case that touches a full review path. Rule 4
  gives them full review, so they are not misses of the run.
- `waste`: the cases that get the safe value with the cheap value as their label: `shots` on an
  `output` case, `full` on a `light` case.

A miss costs more than a waste. The line after the tables gives the pick of each axis: the lowest
threshold with no misses, or none when each threshold has a miss. When no case has an answer, the line
gives no pick. For the review pick, a held case counts as a miss. The full review paths of rule 4
can change, and the value must not depend on them.

Set the pick of the proof axis as the `outputProofThreshold` and the pick of the review axis as the
`lightReviewThreshold` of the settings of the team, on the settings page of the web app
([ADR 0036](../../../../docs/adrs/0036-the-store-holds-the-runner-settings-of-each-team.md)). Each
pick of the runner reads them, and the shape records them. Both are 0.8 in `DEFAULT_TEAM_SETTINGS`.
The last line of the report gives the default values.

A skim label is out of the eval: the size rule picks `skim`, not Jev.
