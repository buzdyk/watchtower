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

## Next

No script asks Jev about the cases yet. A run of the cases tunes `OUTPUT_THRESHOLD` and `LIGHT_THRESHOLD`
in `src/handoff-shape.ts`. Both start at 0.8.
