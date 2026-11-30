# 0016. The merge of a PR files the leftover extractions

[ADR 0041](0041-a-release-resolves-a-conflict-of-local-commits-in-a-scratch-worktree.md) adds a third exception: the supervisor files the extraction of each test file that failed in the test phase of `op_resolve`, with `leftover`.

Status: accepted
Date: 2026-10-28

## Context

An agent records work that has no ticket as an extraction on its watch. The user files it to
Linear, drops it, or fixes it in the watch. Mark done fails while the watch has an unfiled
extraction.

The runner checks the PRs of the open watches for a merge, and calls `POST /watches/:id/merged`
(WT-457). The route closes the watch after the checks of Mark done. An unfiled extraction keeps
the watch open, so the user files the leftover extractions by hand after each merge.

## Decision

The user files, drops or fixes each extraction. Two exceptions:

- With `WATCHTOWER_EXTRACTION_AUTO=1`, the API files, drops or fixes an extraction when the
  Jev hint answers File, Drop or Fix here. The user can undo a drop or a fix.
- The merge of the PR of a watch files its leftover extractions.

Each extraction records who took its last action in `decidedBy`: `user`, `jev` or
`watchtower`. Only the actions of the user are labels of the extraction question.

The merge filing works as follows:

- The merged-PR check of the runner files an extraction only when the unfiled extractions are
  the only check of Mark done that fails.
- It files each unfiled extraction that is not filing and has no error, through
  `POST /extractions/:id/file` with `leftover` and no `then`. The issue is in Backlog, in the
  team of the extraction, and no watch starts. The API records `decidedBy` `watchtower`.
- The body of the issue is the body of the extraction and the line
  `Filed by Watch Tower when <prUrl> merged.`
- An extraction whose filing failed stays unfiled. The user files or drops it. A Jev hint
  takes no action on it. The file route stores the body on the extraction, so the body keeps
  the line. Before the user files the extraction, the user removes the line or keeps it.
- With `leftover`, the file route files only an unfiled extraction that is not filing. It
  returns 409 for a dropped extraction, so a drop by Jev or the user since the list of the
  runner stays. Without `leftover`, File also undoes a drop.
- A 409 from the file route skips the extraction: Jev or the user filed, dropped or fixed it.
  Another error logs a line, and the runner goes on to the next extraction. The next check
  tries the extraction again.
- A later check calls the merged route again. When the runner has linked all the issues, the
  route closes the watch.
- A watch with `mergeDoneAt` gets no filing, also after a reopen.
- After the merge, Fix here is not available, to the user or to Jev: the fix goes to a merged
  branch. The fix-here route returns 409, and the web shows no Fix here.
- When the merged route gets the merge of an open watch, each fixing extraction of the watch
  goes back to unfiled, as `/unfix` does, and the merge files it. This also holds for a watch
  that the user marked done before the merge and then reopened. The fixed route returns
  409 after the merge, and `fix_extraction` asks GitHub for the state of the PR before it calls
  the API: a fix after the merge is not in the PR.

The runner does not drop or fix an extraction on a merge. Drop loses work that the agent found,
and Fix here needs a new run on a merged branch.

## Consequences

- The merge of a PR closes its watch also when the watch has leftover extractions.
- Linear gets a Backlog issue for each leftover extraction. The user triages it there.
- The runner finds the case from the text of the block that the merged route returns. The
  contract holds the text (`unfiledBlock`) and its matcher (`isUnfiledBlock`). The unfiled check
  stays the last check of Mark done in the API.
- `decidedBy` `watchtower` marks a filing on merge. The body line of the Linear issue is also a
  record. After a failed filing, the line can also be on an issue that the user filed.
