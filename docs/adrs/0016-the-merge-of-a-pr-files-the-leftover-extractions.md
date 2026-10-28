# 0016. The merge of a PR files the leftover extractions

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

The user files, drops or fixes each extraction. One exception: the merge of the PR of a watch
files its leftover extractions.

- The merged-PR check of the runner files an extraction only when the unfiled extractions are
  the only check of Mark done that fails.
- It files each unfiled extraction that is not filing and has no error, through
  `POST /extractions/:id/file` with no `then`. The issue is in Backlog, in the team of the
  extraction, and no watch starts.
- The body of the issue is the body of the extraction and the line
  `Filed by Watch Tower when <prUrl> merged.`
- An extraction whose filing failed stays unfiled. The user files or drops it. The file route
  stores the body on the extraction, so the body keeps the line. Before the user files the
  extraction, the user removes the line or keeps it.
- A 409 from the file route skips the extraction: the user filed, dropped or fixed it. Another
  error logs a line, and the runner goes on to the next extraction. The next check tries the
  extraction again.
- A later check calls the merged route again. When the runner has linked all the issues, the
  route closes the watch.
- A watch with `mergeDoneAt` gets no filing, also after a reopen.

The runner does not drop or fix an extraction on a merge. Drop loses work that the agent found,
and Fix here needs a new run on a merged branch.

## Consequences

- The merge of a PR closes its watch also when the watch has leftover extractions.
- Linear gets a Backlog issue for each leftover extraction. The user triages it there.
- The runner finds the case from the text of the block that the merged route returns. The
  contract holds the text (`unfiledBlock`) and its matcher (`isUnfiledBlock`). The unfiled check
  stays the last check of Mark done in the API.
- Watch Tower stores no marker for a filing on merge. The body line of the Linear issue is the
  record. After a failed filing, the line can also be on an issue that the user filed.
