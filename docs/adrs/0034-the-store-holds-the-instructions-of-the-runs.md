# 0034. The store holds the instructions of the runs

> [ADR 0043](0043-watch-tower-has-no-release-checks.md) removes the check run that this ADR names.

[ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md) moves the settings of `watchtower.yaml`, which this ADR leaves out, to the store. It makes the files of the write check of the Edit row default hold paths: `packages/api/src/routes/bundles.ts`, `packages/api/src/bundle-seed.ts`, `packages/api/src/bundle-import.ts`, `packages/runner/src/bundle.ts`, `packages/contract/src/client.ts`, `packages/runner/src/run-env.ts`, `packages/runner/test/bundles.test.ts`, the tool lists of the runs and of the ops session (`packages/runner/src/tools.ts` and `packages/runner/src/*-tools.ts`) and the MCP server build, `packages/runner/src/mcp-servers.ts`.

Status: accepted
Date: 2026-11-13

## Context

The instructions of a run were files in the target repo: the skills in `docs/skills/`, the
bindings in `docs/agents/`, and the scripts that the skills run (`scripts/prose-lint` with its
rules in `scripts/prose-lint.d/`, and `scripts/open-threads`). A run loaded the skills from its
checkout. Handoff runs and answer runs start with `/handoff-pr` and `/answer-pr`
(`packages/runner/src/prompts.ts`). Their prompts point to the binding `runner-tools.md`.

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) adds a target
repo for each team. A project repo has no copy of these files, or an old copy. A change to an
instruction needs a PR in the repo of each team.

## Decision

The store is the source of the instructions. The runner gets the instructions of its team
from the api and loads them into each run. A target repo gives no skills, bindings or scripts.
Its `AGENTS.md` still applies, and wins over the `AGENTS.md` of the team.

| Point | Decision |
| -- | -- |
| Bundle | A bundle is a named set of files: skills, bindings and scripts, at the paths that the skills use, the handoff files, and the `AGENTS.md` of the team at its root. One file of a bundle is a skill, a binding, a script, a handoff file or the `AGENTS.md` of the team. The system prompt of each turn of an agent run, a chat, a check run and the resolver session of the team holds the `AGENTS.md` of the team. Each subagent of a run gets it too. So the code rules of a team are in its bundle, and its project repos carry no trace of Watch Tower. |
| Handoff files | The blocks of the first message of a handoff run and the shape table that picks the blocks and the skills of each shape, in `handoff/` ([ADR 0031](0031-the-runner-picks-the-shape-of-a-handoff-run.md)). The runner reads them from the version at each claim of a handoff run, with a cache by the ID of the version, and does not write them to the plugin directory. The api refuses a version whose handoff files fail the checks of ADR 0031, and the runner uses the handoff files of the last version that passed them since the runner started. The runner has no handoff files of its own: with no good handoff files, a handoff run fails at the claim. The predicates of the rules, the facts that they read, the runner tools and the merge check stay in the runner. |
| Version | Each change to a bundle makes a new version. The store keeps all versions. A version does not change. |
| Team | Each team has one bundle. The api gives the runner the current version of the bundle of its team. |
| Load | The runner writes the bundle version to a directory for each run. It loads the directory through the `plugins` option of the Agent SDK. Each run, chat and check run loads it. |
| Repo skills | A run of the runner uses the skills of its bundle, not the skills of the target repo. |
| Record | Each run records the bundle version that it loaded. The watch page shows it. |
| Edit | A person writes a version of a bundle in the web app, or with `make bundle-import` from a directory of the checkout. No run and no merge runs that command. The web app shows the diff of each version. A run cannot write a bundle. A run that finds a change to an instruction calls `record_extraction`. |
| Process profile | The process profile of a team ([ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md), process profile) is its bundle. A `light` team gets a bundle with fewer steps. |
| Seed | The first version of the `WT` bundle on a new stack is the export file of `make bundle-export` when it exists. With no export file, it is the starter bundle of the repo. After the seed, a person edits the bundle in `/bundles/wt`. The seed reads no git commit. |
| Git | The instruction files are not in the watchtower repo. `.claude/skills/` and its links are not in it. The exception is `scripts/prose-lint` with `scripts/prose-lint.d/`: CI and the hook run it, so it stays in git, and the bundle has a copy. A second exception is the starter bundle, `bundles/starter/`: it is in git, only the seed and `make bundle-import` read it, and no run reads it. The sessions of a person in `/workspace` get the `WT` bundle with `make skills`, which writes it to the checkout as ignored files. |

Rejected:

- Instructions in the runner package: each change needs a release and a new install in each
  devcontainer. The runner package holds no instruction text, also no handoff files.
- Instructions in the git of each target repo: each change needs a PR in each repo, and the
  copies drift.
- Git as the source, with a sync to the store on merge: a change still needs a PR.
- Instruction text in the prompt: a skill starts with a slash command, and the skills read the
  bindings and run the scripts as files. This rejects the skills in the prompt, not the
  `AGENTS.md` of the team: that file holds rules for each turn, not steps that a skill runs.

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
- The sessions of a person in `/workspace` use the bundle only after `make skills`. A change to
  the bundle after it needs a new `make skills`.
- The ADRs and the docs link to the bundle (`/bundles/wt` in the web app), not to the files.
- The copy of `scripts/prose-lint` in git and the copy in the bundle can differ. `make skills`
  does not write a path that git tracks.

## Related

- ADRs: [0009](0009-runner-handoff-runs.md),
  [0011](0011-chats-run-in-the-primary-checkout.md),
  [0025](0025-answer-runs-draft-the-replies-of-a-review-round.md),
  [0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md).
- Issues: WT-424 (epic), WT-430, WT-788, WT-793 (the files leave git).
