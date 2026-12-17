# 0028. Dev runs and handoff runs save documents of their issue

> [ADR 0043](0043-watch-tower-has-no-release-checks.md) removes the check run that this ADR names.

Status: accepted
Date: 2026-11-07

## Context

[ADR 0007](0007-runner-implementation-runs-commit-and-push.md) gives a dev run no Linear write
except through the `watchtower` tools, and a dev run ends done only with a PR or a hand back.
[ADR 0009](0009-runner-handoff-runs.md) gives a handoff run `save_proof_document`, which creates or
updates a document on the issue of the run. A dev run has no such tool.

Some issues ask for a document and no change to the repo, for example a plan or a study (WT-388).
A dev run cannot deliver such an issue: it has no tool that writes the document, and it fails with
"The agent ended without a PR." when it opens no PR.

The api records each Linear document that a run saves, in `run_documents` (WT-676).

[ADR 0003](0003-workflow-statuses.md) gives In Review the meaning "PR open". This ADR changes that
row: an issue is also In Review with a document of the issue and no PR.

## Decision

- `save_proof_document` becomes `save_issue_document({ title, content, id? })`. It returns the id
  and the URL of the document.
  - Without `id`, it creates a document on the issue of the run.
  - With `id`, it replaces the title and the body of that document. Only a document of the issue of
    the run changes. A document of another issue, of a project, or an unknown id gets a tool error,
    and nothing changes in Linear.
  - With `id` and `append: true`, the content is a section. The runner reads the stored content
    of the document and adds the section at its end, and the title stays
    ([ADR 0031](0031-the-runner-picks-the-shape-of-a-handoff-run.md)). A failed read writes nothing.
    When the stored content already ends with the section, nothing is written.
- A dev run and a handoff run have the tool. A merge run, an answer run, a scoping run, a check run
  and a chat do not.
- A dev run and a handoff run have `upload_proof({ path, title? })`
  ([ADR 0009](0009-runner-handoff-runs.md)). The path is a file in the worktree of the run. The
  file goes to the issue of the run, and the tool returns its asset URL. The agent puts the URL in
  the document with `save_issue_document`. A path outside the worktree, an env file and a file with
  the value of a runner secret get a tool error. A merge run, an answer run, a scoping run, a check
  run and a chat do not have the tool. No run uploads a file from a URL.
- After each save in Linear, the runner records the document in the api, with the action
  `created` or `updated`. When the record fails, the tool error names the id and the URL of the
  document, so the agent calls the tool again with the `id`.
- The push gate denies `mcp__linear__save_document` and the Linear attachment writes. In a dev run
  and a handoff run, the deny reason names `save_issue_document` and `upload_proof`.
- A dev run that ends with no `open_pr` call and no PR, and that has a document in the api, ends
  done when its branch has no commits ahead of the base of its PR and no uncommitted changes. The
  runner moves the issue to In Review. When the move fails, the runner logs it, and the run stays
  done. No handoff run follows: the run has no PR.
- A failed `open_pr` call in the turn still decides the end of the run. A document does not make
  that run done.
- A branch with commits ahead of its base or with uncommitted changes needs a PR. The run fails with
  "The agent ended without a PR.", also with a document. When the runner cannot read the branch,
  the run fails with an error that names the failed read.
- A chat turn on a failed dev run that saves a document in that turn ends the run as above: done,
  with the issue in In Review, when the turn has no `open_pr` call, the run has no PR and the branch
  has no work. Only a save that Linear accepted and the api recorded counts. A document does not end a
  failed run that has a PR: the run stays failed with its earlier error. When the runner cannot read
  the PR of the run, the run fails with an error that names the failed read.
- When a chat turn on a failed run ends with a new error, the runner posts that error in the chat
  one time, for example after a document on a branch with work, or after a failed `open_pr` call.

Rejected: a separate run kind for document tasks. A dev run already has the issue, the worktree and
the tools. Only the end check differs.

Rejected: a patch of a part of the document body. A whole body in each call keeps the tool simple.

## Consequences

- A document task goes through the same flow as a code task: Todo, a dev run, In Review. The user
  reads the document on the issue and moves the issue to Done.
- A document does not hide the work of a branch: commits or changes that no PR carries fail the
  run, and the user sees them.
- The proof document of `/proof-pr` in a handoff run uses `save_issue_document`. The api also
  records it.
- A chat turn can fix a dev run that failed with "The agent ended without a PR.": the agent saves the
  document, and the run ends done when its branch has no work. A chat turn with no save, no
  `open_pr` call and no hand back leaves the run failed.
- A run cannot write a project document.
- A document of a dev run can show images, for example screenshots of the web app that the run
  made in its worktree. Only a file in the worktree goes to the issue.

## Related

- ADRs: [0003](0003-workflow-statuses.md), [0007](0007-runner-implementation-runs-commit-and-push.md),
  [0009](0009-runner-handoff-runs.md), [0025](0025-answer-runs-draft-the-replies-of-a-review-round.md),
  [0034](0034-the-store-holds-the-instructions-of-the-runs.md).
- Bindings: `runner-tools.md` of the `wt` bundle (`/bundles/wt` in the web app).
