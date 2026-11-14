# 0036. The store holds the runner settings of each team

Status: accepted
Date: 2026-11-14

## Context

The runner reads its settings from `watchtower.yaml` at the `/workspace` of its devcontainer
([ADR 0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md),
[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md)). It reads the
file only at its start, so a change needs a restart of the runner
([ADR 0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md)). A project
devcontainer needs its own copy of the file.

[ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md) moves the instructions of the
runs to the store, and makes the bundle of a team its process profile. It leaves the settings of
`watchtower.yaml` out.

## Decision

The store is the source of the runner settings. The runner gets the settings of its team from the
api. No file gives settings.

| Point | Decision |
| -- | -- |
| Settings | All seven keys: `merge_main`, `handoff_after_dev`, `dev_after_scoping`, `auto_merge`, `merge_hold_paths`, `max_runs`, `release_test_pr`. `watchtower.yaml` and its parser go away. The process profile is already the bundle of the team ([ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md)). |
| Team | Each team has its own settings. A team with no settings version gets the defaults of the runner. |
| Version | Each save makes version N+1 with a note, as with bundles. A version does not change. A write takes `base` and gives 409 on a stale base. |
| Edit | A person edits the settings in the web app. A run cannot write them: no MCP tool and no runner client method writes. |
| Load | The runner reads the settings of its team at start, and again on each change. The next decision uses the new value. No restart. |
| `--max-runs` | The flag of `serve` still goes over `max_runs` of the store. |
| Seed | A migration writes `WT` version 1 with the values of `watchtower.yaml` on `main`, without the `watchtower.yaml` hold path. |

Rejected:

- One row with no history: no record of a change to `auto_merge`.
- `max_runs` and `release_test_pr` in a file: two sources, and a project devcontainer needs a
  file.
- A read at start only: a change still needs a restart.

## Consequences

- No PR review applies to a change of `auto_merge` or `merge_hold_paths`. The versions and their
  notes are the record.
- `watchtower.yaml` is not a default hold path.
- A change to a setting applies to the next decision of the runner, with no PR and no restart.
- A run cannot change the settings of its team.

## Related

- ADRs: [0013](0013-merge-runs-and-the-update-of-the-primary-checkout.md),
  [0017](0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md),
  [0020](0020-the-publish-queues-the-dev-runs.md),
  [0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md),
  [0026](0026-the-runner-process-publishes-each-done-release-to-github-and-linear.md),
  [0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md),
  [0030](0030-a-search-session-reads-the-web-for-scoping-runs-and-chats.md),
  [0031](0031-the-runner-picks-the-shape-of-a-handoff-run.md),
  [0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md),
  [0034](0034-the-store-holds-the-instructions-of-the-runs.md).
- Issues: WT-788 (epic), WT-805.
