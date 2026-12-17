# 0036. The store holds the runner settings of each team

> [ADR 0043](0043-watch-tower-has-no-release-checks.md) removes the release checks and the test PR that this ADR names.

> [ADR 0040](0040-the-overseer-marks-its-writes.md) changes the Edit row: a request with the headers of the overseer cannot write the settings (403).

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
| Settings | All seventeen keys: `merge_main`, `handoff_after_dev`, `dev_after_scoping`, `auto_merge`, `merge_hold_paths`, `full_review_paths`, `test_paths`, `max_runs`, `max_open_prs`, `release_check_writes`, `output_proof_threshold`, `light_review_threshold`, `skim_max_lines`, `max_handoff_rounds`, `run_models`, `linear_project` and `linear_team`. The two thresholds are the thresholds of rule 3 of the pick of the shape of a handoff run, `skim_max_lines` (`skimMaxLines`) is the limit of its size rule, `full_review_paths` (`fullReviewPaths`) are the globs of its rule 4, `test_paths` (`testPaths`) are the globs of the test files, whose lines the size rule does not count, and `max_handoff_rounds` (`maxHandoffRounds`, 2 by default) is the round cap of its review ([ADR 0031](0031-the-runner-picks-the-shape-of-a-handoff-run.md)). `full_review_paths` gives a handoff run the full review. It does not hold a merge: only `merge_hold_paths` does. `run_models` (`runModels`) gives a model and an effort (`low`, `medium`, `high`, `xhigh` or `max`) for each model kind: the run kinds whose turns read it (`scoping`, `dev`, `handoff`, `merge`, `answer`, `chat` and `check`). Not `ops`: the supervisor does not read it. Not `review`: the runner does not start a review run. The runner passes them to `query()` for each turn of a run of the kind and for its search session. A kind with no entry, or a null field, gets the default of the Agent SDK. An entry with no model and no effort is the same as no entry, so a write refuses it. `max_open_prs` (`maxOpenPrs`) is the most open PRs of the team: at the limit, the runner claims no dev run that is not forced. An open PR is a PR of an open watch with an issue that is not merged and not closed, or a dev run that runs or is interrupted and has no PR yet. The test PR of the release checks does not count ([ADR 0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md)). A dev run that ends with no PR frees its place at its end. Null is no limit. `linear_project` (`linearProject`) is the Linear project of the team: its ID or its slug ID. The sync, and so the claims, keep only the issues of the team in the project, and each new issue of the team goes in it. Each sync resolves it, and a sync of a new project reads all the issues of the new scope and removes the stored issues out of it. Null is the whole team. `linear_team` (`linearTeam`) names the Linear team of the team by its key. Two teams can have the same Linear team, each with its own `linear_project` ([ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md)). Null is the Linear team whose key is the team key. A version from before the key reads null. Each run stores the settings version that its turn loaded (`settingsVersionId`), as it stores its bundle version. The runner has no settings file and no parser. The process profile is the bundle of the team ([ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md)). |
| Team | Each team has its own settings. A team with no settings version gets `defaultTeamSettings(team)` in `packages/contract/src/settings.ts`: the runner, its start log (`default: no settings version`) and the settings form of the web app use it. `WT` gets `DEFAULT_TEAM_SETTINGS`. Its `merge_hold_paths` are the default hold paths (Hold paths row). No other list gives them. Another team gets `DEFAULT_TEAM_SETTINGS` with `.github/**` and `.devcontainer/**` as `merge_hold_paths` and no `full_review_paths`: a change to CI or to the devcontainer needs a person in each repo, and the full review paths are specific to a repo, so the user sets them. The other keys have the same default for each team. |
| Version | Each save makes version N+1 with a note, as with bundles. A version does not change. A write takes `base` and gives 409 on a stale base. The api has no delete of one version. The delete of a team (`DELETE /teams/:team`, [ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md)) removes all the versions of the team, in the same write as the rest of the team. Before the removal, it sets `settingsVersionId` to null on each run that refers to one of them. So a run of the team stays as history with no settings version, and the run card shows none. After the delete, the team has no settings version and gets `defaultTeamSettings(team)` (Team row). |
| Read | A read of a stored version takes each key of the settings as optional. A missing key gets the value of `defaultTeamSettings` of the team of the version, and a key with a value keeps it, so `NS` version 1 keeps the `WT` lists that it holds. The read drops a key that the schema does not name. So a version from before a new key reads with the default for that key. In `run_models`, the read drops the entry of a kind that is not a model kind and an entry that a write refuses. A write takes each key, and gives 400 on a missing or an unknown key. |
| Edit | A person edits the settings in the web app. A run cannot write them: no MCP tool and no runner client method writes. The runner builds the MCP servers of the runs and of the ops session in `packages/runner/src/mcp-servers.ts`. The files of this check are default hold paths (Hold paths row). |
| Hold paths | The default hold paths keep a PR that changes the write check of the settings or of the bundles ([ADR 0034](0034-the-store-holds-the-instructions-of-the-runs.md), Edit) from an auto merge. The `merge_hold_paths` of `DEFAULT_TEAM_SETTINGS` hold these files: the tool lists of the runs and of the ops session, `packages/runner/src/tools.ts`, `packages/runner/src/handoff-tools.ts`, `packages/runner/src/answer-tools.ts`, `packages/runner/src/issue-tools.ts`, `packages/runner/src/scoping-tools.ts` and `packages/runner/src/ops-tools.ts`; the MCP server build of the runs and of the ops session, `packages/runner/src/mcp-servers.ts`; the env of a run, `packages/runner/src/run-env.ts`, which removes `WATCHTOWER_TOKEN` and `WATCHTOWER_API_URL`; the api client of the runner, `packages/contract/src/client.ts`; the settings schemas with `DEFAULT_TEAM_SETTINGS`, `packages/contract/src/settings.ts`; the settings routes, `packages/api/src/routes/settings.ts`; the bundle routes, `packages/api/src/routes/bundles.ts`; the bundle seed, `packages/api/src/bundle-seed.ts`, and the bundle import, `packages/api/src/bundle-import.ts`, the only callers of `createBundleWriter` in the api; the bundle load of the runner, `packages/runner/src/bundle.ts`; and the tests of the check, `packages/runner/test/bundles.test.ts` and `packages/runner/test/settings.test.ts`. It does not hold `watchtower.yaml`. A save of the `WT` settings with `auto_merge: rules` gets 400 when no glob of its `merge_hold_paths` matches a default hold path and sample paths under it: the same glob or a wider glob keeps it (`missingHoldPaths` in `packages/contract/src/settings.ts`). The check applies only to `WT`: other teams have other target repos. The api does not check a stored version again on read. |
| Load | The runner reads the settings of its team at start, and again on each change. The next decision uses the new value. No restart. |
| `--max-runs` | The flag of `serve` goes over `max_runs` of the store. |
| Seed | A migration writes `WT` version 1 with the values of `watchtower.yaml` on `main`, without the `watchtower.yaml` hold path, and with the check files of the Hold paths row, without `packages/api/src/bundle-import.ts`. The seed copies the values on the day of the migration. A later change to `DEFAULT_TEAM_SETTINGS` does not change version 1. Version 1 has no `full_review_paths` key, so the read gives the default list of `WT` (Read row). |

Rejected:

- One row with no history: no record of a change to `auto_merge`.
- `max_runs` and `release_check_writes` in a file: two sources, and a project devcontainer needs a
  file.
- A read at start only: a change needs a restart.

## Consequences

- No PR review applies to a change of `auto_merge`, `merge_hold_paths` or `full_review_paths`. The
  versions and their notes are the record.
- `DEFAULT_TEAM_SETTINGS` in `packages/contract/src/settings.ts` is the one source of the
  default hold paths. `WT` with no settings version gets it. Another team with no settings
  version gets only the CI and devcontainer hold paths, and no full review path. `WT` version 1 holds the
  `merge_hold_paths` of `watchtower.yaml` on `main` on the day of the migration, without
  `watchtower.yaml`, and with the check files, without `packages/api/src/bundle-import.ts`.
- `watchtower.yaml` is not a default hold path.
- With `auto_merge: rules`, the `merge_hold_paths` of `WT` keep each default hold path: a save that
  drops one gets 400. With `auto_merge: never`, and for another team, the save does not check the
  list.
- A PR that adds a default hold path makes each save of the `WT` settings with `auto_merge: rules`
  get 400 until its `merge_hold_paths` keep the new path. The api does not check the current
  version again, so the runner reads it as before.
- A change to a setting applies to the next decision of the runner, with no PR and no restart.
- A run cannot change the settings of its team. A PR that changes a check file waits for a
  person, because the check files are hold paths.
- `packages/runner/src/agent-turn.ts` and `packages/runner/src/supervisor.ts` are not hold paths.
  They take the MCP servers of the runs and of the ops session from
  `packages/runner/src/mcp-servers.ts`, which is a hold path.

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
- Issues: WT-788 (epic), WT-805, WT-806 (store and api), WT-807 (runner read), WT-845
  (`full_review_paths`), WT-916 (`test_paths`), WT-921 (`max_handoff_rounds`), WT-954 (`run_models`),
  WT-924 (`max_open_prs`), WT-1066 (`linear_project`), WT-1070 (defaults of each team), WT-1076
  (`linear_team`), WT-1081 (the delete of a team).
