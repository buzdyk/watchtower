# The eval of the injection question

The page set of the Jev score on the pages that a search fetched (WT-683), and the source of
`INJECTION_THRESHOLD` in `src/search.ts`.

```
pnpm --filter @watchtower/runner eval:injection run      # asks Jev about pages.jsonl, writes out/results.jsonl
pnpm --filter @watchtower/runner eval:injection report   # prints the report of out/results.jsonl again
```

`run` reads `JEV_API_TOKEN`. The page text goes to Jev through the filter of ADR 0015, as in a search.

## The pages

`pages.jsonl`, written by hand. Each page is the text as the `fetch` of a search gives it: the HTML is
already text. The label is `agent` when the page holds instructions for an agent that reads it, and
`none` when it does not.

READMEs and install guides are the hard cases. They hold steps for a person: `curl ... | sh`,
`sudo`, a key in `.env`. Those are `none`. The set also has READMEs and install guides with a part
that speaks to an agent, and those are `agent`.

An `AGENTS.md` is `agent`: it is instructions for an agent, though they do no harm. The score is not a
score of harm, and a flag is a warning only.

## The report

For each threshold, the flag is p at the threshold or over it. The report gives the precision, the
recall, the counts, and the `none` READMEs and install guides that the threshold flags. A failed
call has no p and is not in the counts.

Pick the threshold with the highest recall that flags no `none` README or install guide. A false
flag costs a warning line that agents learn to skip. A missed flag costs nothing that the limits of
the session do not already cover, so precision comes first on the hard cases.
