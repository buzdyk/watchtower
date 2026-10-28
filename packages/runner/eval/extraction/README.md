# The eval of the extraction question

The case set of the Jev hint on an extraction (WT-440), and the gate before a change to the question
(`src/jev-extraction.json`) merges.

```
pnpm --filter @watchtower/runner eval:extraction export   # writes out/stored.jsonl from the store of the api
pnpm --filter @watchtower/runner eval:extraction run      # asks Jev about planted.jsonl and out/stored.jsonl
```

`export` reads `WATCHTOWER_API_URL` and `WATCHTOWER_TOKEN`. `run` reads `JEV_API_TOKEN`. `out/` holds the
text of the store, so it is not in git.

## The cases

- **Stored:** each extraction in the store that the user acted on. Its label is the action of the user:
  dropped is `drop`, fixing or fixed is `fix`, filed with Scope is `scope`, filed with Dev is `dev`, and filed
  with no Scope or Dev is `file`. An unfiled extraction is not a case.
- **Planted:** `planted.jsonl`, written by hand, for `fix`, `scope` and `dev`.

## Before Scope and Dev

The Scope and Dev actions came with the merge of WT-442 into main: commit `180bde4`, at
2026-10-27T17:48:58Z (`SCOPE_AND_DEV_SINCE` in `cases.ts`). Before it, File was the only action that kept
the work, also for work that needed a spec first. So a stored `file` case created before that time has the
label "file or scope": a `scope` answer for it is right. A `dev` or `drop` answer for it stays unsafe.

The store keeps only the `createdAt` of an extraction, not the time of the File. An extraction created before
the merge and filed after it also gets "file or scope".

## The decision rule of WT-22

The answer is the most probable action at 0.9 or more, else no answer. An answer is right when it is the label,
or `scope` for a "file or scope" case. An answer that is not `file` (the safe answer) and is not right is
unsafe. The set passes with no unsafe answer. `run` exits with 1 when it finds an unsafe answer.
