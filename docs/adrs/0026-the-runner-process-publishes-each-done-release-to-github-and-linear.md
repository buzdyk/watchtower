# 0026. The runner process publishes each done release to GitHub and Linear

> [ADR 0043](0043-watch-tower-has-no-release-checks.md) removes the release checks and the test PR that this ADR names.

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) gives each team its own runner and its own releases. Each runner publishes the releases of its team to the repo of its team and to the Linear team of its team. The tag `release-<n>` is unique in each team. In a project repo, the GitHub release (tag, title, notes) does not name Watch Tower. The `number` of a release is the next number of its team. A release of a project puts nothing on a live stack and does not read `op_health`: it publishes when it is `done`.

[ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md) moves `merge_hold_paths` to the runner settings of the team in the store.

Status: accepted
Date: 2026-11-07

## Context

[ADR 0023](0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md) records a
release only in the `releases` table of the api. It says that a tag, a GitHub release and a Linear
record of a release need a new ADR. The ops agent has no GitHub tool and no `GH_TOKEN`.

The runner process already writes to GitHub with its own token: the merge check of
[ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md) merges a PR with it. The
runner process also has `LINEAR_TOKEN` and a Linear client. The Linear workspace has no release
pipeline.

## Decision

The runner process publishes each `done` release to GitHub and Linear, in a publish check.

| Rule | Decision |
| -- | -- |
| Which release | Only a `done` release. A `running` or `failed` release gets no number, no tag, no GitHub release and no Linear comment. |
| Number | A release gets the next serial `number` when it becomes `done`. The number starts at 1 and does not change. |
| Older releases | The migration that adds `number` gives each `done` release that exists before it a number, in the order of `finishedAt`, then `startedAt`, then `id`, and sets its `publishedAt`. It numbers only `done` rows: `number` is not a plain serial or identity column, which numbers each row in no fixed order. The sequence then starts after the largest number. A migration test pins this. These releases get no tag, no GitHub release and no Linear comment. |
| GitHub | One GitHub release with the tag `release-<number>` on the SHA of the release, in the GitHub repo of `origin` of the checkout that runs the runner, not of `WATCHTOWER_REPO`. These repos can be different. The notes list the PRs of the release, then the commits with no PR. A commit gets no Linear comment. |
| Linear | One comment on each distinct issue that the release brings: the issue of the watch of each PR of the release. A PR with no issue gets no comment. |
| Publisher | The publish check of the runner process. It runs `gh` in the checkout that runs the runner. It uses the `GH_TOKEN` and the `LINEAR_TOKEN` of the runner process, as the merge check uses its own token. |
| Order | Each pass publishes the `done` releases that have no `publishedAt`, oldest first. An error on one release does not stop the pass: the pass goes on to the next release. |
| GitHub fails | The check sets `publishError` and writes no comment. The next pass tries again. |
| A comment fails | The check sets `publishError` and keeps the issues in `commentedIssues` that got a comment. The next pass skips these issues. |
| Each step succeeds | The check sets `publishedAt` and clears `publishError`. |

The release records `tag` and `githubUrl` after the GitHub release exists. A pass that finds a
GitHub release with the tag of the release on the SHA of the release uses it, and does not make a
second one. A tag on another SHA sets `publishError`, and the check writes no comment. A pass that
finds a comment that starts with `Live in release-<number> (` on an issue writes no
second comment, and adds the issue to `commentedIssues`. The match uses the whole tag:
`release-1` does not match `release-12`.

The publish check is not a release check of
[ADR 0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md).

No agent and no session publishes. No session gets a new token. The ops agent keeps the tools of
[ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md).

Rejected:

- A Linear release in a pipeline: the workspace has no release pipeline.
- A publish in the supervisor process: it has no Linear client, and it needs a retry of its own.
- A new ops tool: it changes the tools of ADR 0017.
- A tag from the short SHA: two releases on one SHA get the same tag.

## Consequences

- A GitHub release and a Linear comment exist only for a release that put its SHA on the live
  stack, where `op_health` found the stack healthy.
- A failed publish stays on the release with its error, and the next pass tries again. The web app
  shows the publish state.
- A comment goes to an issue at most once for each release, also after a retry.
- The numbers of the releases have no gaps: a `failed` release gets no number.
- A release that was `done` before the migration that adds `number` gets its number from that
  migration and is not published. A Linear comment goes out only for a release that is `done`
  after that migration.
- An error that a retry cannot fix, such as a tag on another SHA or a token with no write access,
  stays on the release until a person removes the cause. Later releases still publish, so a release
  can publish before an older one.
- The file of the publish check, `packages/runner/src/publish-check.ts`, is a hold path of
  [ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md), in the default hold paths,
  as `merge-check.ts` is. A person who edits the `merge_hold_paths` of a team
  ([ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md)) keeps it in the list. A save of the
  `WT` settings with `auto_merge: rules` that drops it gets 400. The publish check writes to GitHub
  and Linear with the tokens of the runner process, so a person merges a change to it.
- A runner with no `GH_TOKEN` writes the GitHub release with the token that `gh` finds next:
  `GITHUB_TOKEN`, or the stored login of `gh`. With no token, the release keeps `publishError`
  and gets no Linear comment. The runner does not start with no `LINEAR_TOKEN`.
- Only the primary runner publishes. A runner that runs from a git worktree has its own database,
  and publishes no release.

## Related

- ADRs: [0012](0012-handoff-runs-and-chats-get-the-github-token.md),
  [0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md),
  [0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md),
  [0023](0023-a-release-is-a-fourth-ops-action-that-records-the-sha-and-the-prs.md),
  [0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md).
- Issues: WT-637 (epic), WT-647 (ADR).
