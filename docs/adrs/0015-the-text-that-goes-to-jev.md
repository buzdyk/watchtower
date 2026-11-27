# 0015. The text that goes to Jev

[ADR 0031](0031-the-runner-picks-the-shape-of-a-handoff-run.md) adds the Jev call `handoff`: it sends the title and the description of the issue, and the paths of the branch files with their added and removed line counts. A file whose path matches a glob of `testPaths`, a setting of the team, is a test file: its line starts with `test`, and the totals give the lines of the code files and the lines of the test files apart. A handoff run with a range sends only the files of the range. A line after the issue says what the range is. It is the changes of a merge after a review round, or the commits after a closed review round. For the commits after a closed round, the line says that the round and its proof cover the branch before the round.

Status: accepted
Date: 2026-10-28

## Context

Jev is the judgment model of TypeSafe. The runner calls the hosted Jev API, and Jev can keep the
text that it gets. Each new use of Jev sends more text:

- Routing hints (WT-108): the title and the description of the issue of a sighting.
- Extraction checks (WT-440): the text of the extraction, the watch messages before it, and the
  paths of the files that the branch changes.
- Injection scores (WT-683): the URL and the text of each page that a search session fetched.
  The text is the page text that `fetch` gave the search agent, at most 40,000 characters.
- Evals (WT-400) and the checks of WT-47 add more text of the same kinds.

The runner masks the values of its own secrets (`SECRETS` in `packages/runner/src/run-env.ts`)
in the text that agents write (WT-89). That mask does not catch other secrets, for example a key
in a file of a target repo that an agent quotes in a message, or a token in the text of an issue.

## Decision

The runner sends this text to Jev as is, apart from one filter: the issue text, the extraction
text, the watch messages, the paths of the branch files, and the URL and the text of each page
that a search fetched. Jev is hosted and can keep this text. The page text comes from the public web. It can hold a
secret that a page leaks, and the filter takes out the formats that it knows. The store does not
keep the page text: the search gets only the model, the highest score, the flagged URLs and the
unscored URLs. The runner
sends no file and no diff to Jev. A watch message can quote a part of a file. That text goes to
Jev as part of the message, through the filter.

Each Jev call goes through one request path in `createJev` (`packages/runner/src/jev.ts`). The
request path builds the state with `jevState`, the filter. The filter puts `[redacted]` in place
of:

- The value of a runner secret, through `masked()`.
- A private key block, from its `-----BEGIN ... PRIVATE KEY-----` line to its `END` line. A block
  with no `END` line goes to the end of the text.
- A token of a known format: GitHub, Linear, Anthropic, OpenAI, an AWS access key, Slack, a JWT.
- The value after a name that contains `password`, `secret`, `token` or `api_key`, then `=` or
  `:` on the same line. The value has 8 or more characters and no space. The name stays.

The filter runs before the request and before its timeout. Each pattern takes a time that is
linear in the length of the text, and a test keeps it so.

When the filter changes the state, the request path logs the kind of the call and the count of
redactions, with no values.

A new Jev call names its text in this ADR, goes through the request path, and has a test that the
body of the request holds the filtered state.

Rejected:

- No filter: a secret in an issue or in a watch message goes to a third party that can keep it.
- Only the mask of the runner secrets: it does not catch secrets of target repos or of issues.

## Consequences

The filter catches known formats only. A secret in an unknown format, with no secret name in
front of it, goes to Jev. The filter can also take out text that is not secret, for example a
long value after a name with `token` in it. Jev then judges a state with `[redacted]` in it.

The filter does not apply to the text that goes to Linear or to the store. A self-hosted Jev is
separate work.

## Related

- ADRs: [0012](0012-handoff-runs-and-chats-get-the-github-token.md), [0030](0030-a-search-session-reads-the-web-for-scoping-runs-and-chats.md).
- Issues: WT-441 (the filter), WT-108 (routing hints), WT-440 (extraction checks), WT-400
  (evals), WT-47 (checks), WT-89 (the mask of the runner secrets), WT-683 (injection scores of
  fetched pages).
