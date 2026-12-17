## Conventions

- Work in the devcontainer (`.devcontainer/`). It starts the stack with `make up`.
- `.env` files hold secrets: never reproduce their contents in tool calls or messages.
- `repos/` holds the target repos of the runner, gitignored. `repos/watchtower` is a clone of
  this repo: the runner works there (`WATCHTOWER_REPO`), not in this checkout.
- Features get a worktree with `make worktree NAME=<slug>` at `.worktrees/<slug>`, on a branch off
  `origin/main`. They land on `main` through a reviewed PR. `make up` in a worktree runs its own
  stack, with no runner unless `WORKTREE_RUNNER=1`. A worktree runner uses the api of the worktree.
  In a run of the runner (`WATCHTOWER_RUN` is set), no runner starts: prove or verify a runner
  change with its tests, and say so in the proof. See `docs/worktrees.md`.
- After a merge of the base that brings a new migration, follow `docs/migrations.md`.
- Commit and push only when the user asks.

## Source size

Prefer a new module for each concern over adding to a large file. `test/source-size.sh` fails on a
source file over 600 lines or a top-level function over 300 lines (`docs/ci.md`).

## Tests in a run

A run of the runner runs only the tests of what it changed, plus the type check. The full suite
(`make test`, the root `pnpm test`) is the CI job of the PR: a run does not run it.

- The tests of `packages/<name>`: `pnpm --filter @watchtower/<name> test`.
- The type check: `pnpm typecheck`.
- A shell test of the list in `scripts/test-shell`: `bash <test>`, with the environment that the
  list gives it. For the `Makefile`: `WATCHTOWER_RUN=1 bash test/make.sh`.

## Test cost

Add a case as a row of an existing table, at the cheapest level that can fail on it: a schema or
a pure function gets a unit test, not an HTTP or render test. No real waits: inject the delay or
use fake timers. A spawn, a real git repo or a fresh store needs a reason. The rules are in
review lens §3.9a (`docs/agents/review-lens.md`). The CI job shows the wall time of each package
and its 10 slowest test files in the job summary (`docs/ci.md`).

## Issues and ADRs

The Linear team `WT` holds the issues, the specs and the plans. The rules for them are in
`docs/agents/issue-tracker.md`. An ADR in `docs/adrs/` records a ground rule. Write or change an
ADR only when a ground rule changes, and only with the `/adr` skill
(`docs/skills/adr/SKILL.md`). An ADR does not hold the mechanism: the code, the tests and the
specs hold it.

## Agent skills

The store holds the skills, the bindings and their scripts as the `WT` bundle
([ADR 0034](docs/adrs/0034-the-store-holds-the-instructions-of-the-runs.md)). Git does not hold
them. `make skills` writes the current version of the bundle into the checkout, and git ignores
the files that it writes:

- a skill goes to `docs/skills/<name>/SKILL.md`;
- a binding goes to `docs/agents/`;
- a link `.claude/skills/<name>` points to `docs/skills/<name>`. Claude finds the skill and its
  slash command through this link. Other agents read the same file through this section.

Run `make skills` again when the bundle changes. It does not write a path that git tracks, so
`scripts/prose-lint` stays in git for the CI job and the hook. To change a skill or a binding,
use the web app at `/bundles/wt`. Do not edit the files in the checkout: the next
`make skills` replaces them.

The frontmatter of a skill can have keys other than `name` and `description`, for example
`allowed-tools`. Only the Claude harness reads these keys. A binding gives the facts of the
repo, the map of the tools and the method that more than one skill uses. The skills read the
bindings, for example `docs/agents/review-lens.md`.

| Skill | Use it to |
| --- | --- |
| `/grill-pr` | Apply the review lens (`docs/agents/review-lens.md`) to the diff of your own PR, before you ask for review. |
| `/grill-pr-review` | Apply the same lens to the PR of another person. You and the user agree on the draft comments, then the skill posts them to GitHub as one review. |
| `/handoff-pr` | Make a PR ready for review: grill it as the author and then as the reviewer, fix the findings, and record the proof. |
| `/proof-pr` | Record the proof of a PR. A web change gets shots or a video. An api or runner change gets the commands that you ran, with what they printed. The proof goes to the Linear issue, in a Linear document in order, with a link from the PR body. |
| `/answer-pr` | Answer a review round in one pass: put each thread in fix, answer or file, add a pinning test for each fix, grill the fix commits again, then push and reply. |
| `/commit` | Commit on the current branch: the docs in one commit, then the other files as whole files. Only the user starts it. |

The file of each skill is `docs/skills/<name>/SKILL.md`.

## Writing style

All prose follows Simplified Technical English (ASD-STE100). Use one word for one meaning, short
sentences and the active voice. The rules are in `docs/agents/prose.md`. Run
`scripts/prose-lint <path>` to find the patterns that a script can find.
