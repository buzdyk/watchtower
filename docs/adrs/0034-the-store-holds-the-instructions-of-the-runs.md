# 0034. The store holds the instructions of the runs

Status: accepted
Date: 2026-11-13

## Context

The instructions of a run are files in the target repo: the skills in `docs/skills/`, the
bindings in `docs/agents/`, and the scripts that the skills run (`scripts/prose-lint` with its
rules in `scripts/prose-lint.d/`, and `scripts/open-threads`). A run loads the skills from its checkout. Handoff runs and answer runs
start with `/handoff-pr` and `/answer-pr` (`packages/runner/src/prompts.ts`). Their prompts
point to `docs/agents/runner-tools.md`.

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) adds a target
repo for each team. A project repo has no copy of these files, or an old copy. A change to an
instruction needs a PR in the repo of each team.

## Decision

The store is the source of the instructions. The runner gets the instructions of its team
from the api and loads them into each run. A target repo gives no instructions.

| Point | Decision |
| -- | -- |
| Bundle | A bundle is a named set of files: skills, bindings and scripts, at the paths that the skills use. One file of a bundle is a skill, a binding or a script. |
| Version | Each change to a bundle makes a new version. The store keeps all versions. A version does not change. |
| Team | Each team has one bundle. The api gives the runner the current version of the bundle of its team. |
| Load | The runner writes the bundle version to a directory for each run. It loads the directory through the `plugins` option of the Agent SDK. Each run, chat and check run loads it. |
| Repo skills | A run of the runner uses the skills of its bundle, not the skills of the target repo. |
| Record | Each run records the bundle version that it loaded. The watch page shows it. |
| Edit | A person edits a bundle in the web app. The web app shows the diff of each version. A run cannot write a bundle. A run that finds a change to an instruction calls `record_extraction`. |
| Process profile | The process profile of a team ([ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md), process profile) is its bundle. A `light` team gets a bundle with fewer steps. |
| Seed | The first version of the `WT` bundle is a copy of `docs/skills/`, `docs/agents/`, `scripts/prose-lint`, `scripts/prose-lint.d/` and `scripts/open-threads` from `main`, with the git file mode. |
| Git | When the runs load their bundles from the store, the instruction files leave the watchtower repo. `.claude/skills/` and its links leave with them. The sessions of a person in `/workspace` get the `WT` bundle through an export from the store. |

Rejected:

- Instructions in the runner package: each change needs a release and a new install in each
  devcontainer.
- Instructions in the git of each target repo: each change needs a PR in each repo, and the
  copies drift.
- Git as the source, with a sync to the store on merge: a change still needs a PR.
- Instruction text in the prompt: a skill starts with a slash command, and the skills read the
  bindings and run the scripts as files.

Out: the settings of `watchtower.yaml` (WT-788).

## Consequences

- A change to an instruction applies to the next run, with no PR, no release and no restart.
- No PR review applies to a change to an instruction. The diff of each version in the web app
  and the bundle version of each run are the record.
- A run cannot change its own instructions.
- A project repo needs no files for Watch Tower, other than the targets of the target repo
  contract (WT-429).
- A run needs the api to start. With no bundle, the run fails and does not fall back to the
  files of the checkout.
- The sessions of a person in `/workspace` use the bundle only after an export.
- ADRs and the docs that link to `docs/skills/` or `docs/agents/` need a new link when the files
  leave git.

## Related

- ADRs: [0009](0009-runner-handoff-runs.md),
  [0011](0011-chats-run-in-the-primary-checkout.md),
  [0025](0025-answer-runs-draft-the-replies-of-a-review-round.md),
  [0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md).
- Issues: WT-424 (epic), WT-430, WT-788.
