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

## Work tracking

Issues, specs and plans live in Linear, team `WT`. See `docs/agents/issue-tracker.md`.
Ground rules are ADRs in `docs/adrs/`. Create and update them through the skill
(`docs/skills/adr/SKILL.md`, Claude: `/adr`), and only when a ground rule changes. The
mechanism stays in the code, the tests and the specs, not in an ADR.

## Agent skills

The skills, the bindings and the scripts that they run are the `WT` bundle in the store, not
files in git ([ADR 0034](docs/adrs/0034-the-store-holds-the-instructions-of-the-runs.md)).
`make skills` writes the current version into the checkout as ignored files: each skill at
`docs/skills/<name>/SKILL.md`, each binding in `docs/agents/`, and a link
`.claude/skills/<name>` to `docs/skills/<name>`, through which Claude discovers and
slash-invokes the skill. Other agents read the same files via this section. Run `make skills`
again after a change to the bundle. It skips a path that git tracks: `scripts/prose-lint` stays
in git for CI and the hook. A change to a skill or a binding goes through the web app
(`/bundles/wt`), not through the files of the checkout: `make skills` writes over them.
Frontmatter keys beyond `name`/`description` (e.g. `allowed-tools`) are Claude-harness config,
ignored elsewhere. The bindings are the repo facts, tool mappings and shared method that the
skills resolve against (e.g. `docs/agents/review-lens.md`).

### Grill the PR before review

Before requesting review, run the review lens over the PR diff. The lens is
`docs/agents/review-lens.md`; the skill applies it. See `docs/skills/grill-pr/SKILL.md` (Claude: `/grill-pr`).

### Review someone else's PR

The same lens from the reviewer's seat: findings become draft review comments, the set is
worked with the user until confirmed, then posted to GitHub as one review. See
`docs/skills/grill-pr-review/SKILL.md` (Claude: `/grill-pr-review`).

### Hand a PR off for review

An orchestrator that grills a PR from the author's seat and then the reviewer's, fixes as
it goes, and records the proof. See `docs/skills/handoff-pr/SKILL.md` (Claude: `/handoff-pr`).

### Prove a PR

Screenshots or video for a web change, commands and their output for an api or runner change,
uploaded to the Linear issue, put in order in a Linear document on the issue and linked from
the PR body. See `docs/skills/proof-pr/SKILL.md` (Claude: `/proof-pr`).

### Answer a review round

Work the whole round in one pass: triage each thread to fix, answer or file, write the pinning
test for every fix, re-grill the fix commits, then push and reply together. See
`docs/skills/answer-pr/SKILL.md` (Claude: `/answer-pr`).

### Commit

Docs as one commit, then the rest in whole-file buckets, on the current branch. User-invoked
only. See `docs/skills/commit/SKILL.md` (Claude: `/commit`).

### Prose

Write prose in ASD-STE100 Simplified Technical English: one word per meaning, short sentences,
active voice. See `docs/agents/prose.md`. `scripts/prose-lint <path>` flags the patterns it can find.
