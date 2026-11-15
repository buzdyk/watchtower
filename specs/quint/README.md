# Quint specs

Models of the Watch Tower process in [Quint](https://quint-lang.org) (WT-34). The simulator and the
witness tests find stuck states, lost answers and double turns in the model. The model follows the
code: when the code changes, the spec changes in the same PR.

## Run

```sh
pnpm --filter @watchtower/specs typecheck  # quint typecheck of each spec
pnpm --filter @watchtower/specs test       # typecheck, witness tests, and the simulator on each spec
pnpm --filter @watchtower/specs verify     # the model checker (Apalache) on each spec: needs Java
```

`pnpm test` and `pnpm typecheck` at the root also run them. `SAMPLES` (default 2000) and `STEPS` (default
30) set the number and the length of the random traces of `test`. A line of `SPECS` can name its own length
(`<file>:<main>:<step>:<steps>`), and in `test` that length replaces `STEPS`. `verify` checks each spec to the
depth `STEPS` and ignores the length of the line (`check-steps.test.sh`, which `test` also runs, checks it).
For a deep run:

```sh
SAMPLES=50000 STEPS=60 pnpm --filter @watchtower/specs test
```

The package is in the pnpm workspace, so `pnpm install` gets Quint with the lockfile, and the root
checks run the specs. The first `quint run` downloads the Rust evaluator to `~/.quint`, so it needs
network access once.

`verify` needs Java 21 or later: quint 0.33.1 pins Apalache 0.62.4, which needs Java 21. The devcontainer has
Java 17. Install Java 21, then run `verify`. The first `quint verify` downloads Apalache. `verify` skips `process_map.qnt`: the flattener of quint 0.33.1 cannot
flatten its imports with an alias, and its main modules only wrap the machines of the other specs.

```sh
sudo apt-get update && sudo apt-get install -y openjdk-21-jre-headless
```

### One change

`ONLY` checks a selection of the specs: a list of files of `SPECS`, with a comma between them. The check adds
each file that imports a selected file, directly or through another file, from the `import` lines of the files.
So `ONLY=pr.qnt` also checks `extractions.qnt` and `process_map.qnt`, and `ONLY=base.qnt` checks all. A name that
is not a file of `SPECS` fails with the names. The process map export runs only when `process_map.qnt` is in the
selection. While the work goes on, 200 samples are enough:

```sh
ONLY=pr.qnt SAMPLES=200 bash specs/quint/check.sh test
```

`process.qnt` imports only `base.qnt`: it writes the actions of the segments again, and does not import them. When
a change to a segment changes an action that `process.qnt` composes, add `process.qnt` to `ONLY`.

The rule: a run of the runner uses only the targeted check. It does not run the full
`pnpm --filter @watchtower/specs test`, and it does not run `pnpm test` at the root, which includes the specs. CI
runs the full check, and a person can run it by hand: it takes about 10 minutes. Start a check once and wait for its
exit: do not poll its log in a loop.

## Specs

| File | Main module | What |
|---|---|---|
| `base.qnt` | `base_machine` | The shared state and the rules of every segment (module `base`), and the run status machine alone, with the stop of a run by the user and its lock. |
| `ask_resume.qnt` | `ask_resume` | Segment 1: a question, its answer by the user or the overseer, the wakeup and the resume, and the stop of a run with an open question. |
| `runner.qnt` | `runner` | Segment 2: two runners and the supervisor that start, stop, crash and lose the api, the lease, the heartbeat check, the interrupt limit and the usage-limit pause. `partitionStep` adds the lost link and the abort of the turns, and `check.sh` runs the simulator with it. |
| `pr.qnt` | `pr` | Segment 3: the PR stage. The handoff after a dev run, the merge runs when main moves, the merge by the user, the overseer or the merge check of the runner, and the merge that ends a watch once. |
| `implementation.qnt` | `implementation` | Segment 4: the dev run. The start of the run, the order of the dev runs (hold or stack), the push gate, `open_pr`, the hand back, and the chat turn that fixes a failed dev run. |
| `extractions.qnt` | `extractions` | Segment 5: the extractions. The record by the agent, the Jev hint and its action with auto, the decision by the user or the overseer, the filing to Linear and the watch of Scope and Dev, Fix here, the unfiled block of Mark done, and the merge that files the leftovers. |
| `issue.qnt` | `issue` | Segment 6: the issue lifecycle. The Linear status and its copy in the api, the sighting, Jev's hint and the decision, the watch of an issue, the draft and its publish to Todo, and the user message to a watch. A chat is no watch (ADR 0038), so no spec has a chat. |
| `process.qnt` | `process` | The composition (WT-42): the actions of all six segments on one world, with all the actors. It checks the rules that cross segments. Its witnesses take one issue the whole way, also with a crash, and a gap that it found is a witness that expects the broken rule. `check.sh` runs it with 100 steps (see `step`). |
| `process_map.qnt` | `run_map`, `issue_map`, `pr_map` | The process map of the Process tab of the web app (WT-43): the states, the moves and the notes of the run, issue, sighting and PR machines as pure values (module `process_map`), and a witness for each move and each note in its segment. `export-process-map.mjs` writes them to `packages/web/src/processMap.json`. |

Add each new spec to `SPECS` in `check.sh`, as `<file>:<main module>[:<step>[:<steps>]]`.

## Process map

The Process tab of the web app draws the machines of `process_map.qnt`. A change of a machine changes the
JSON of the page:

```sh
pnpm --filter @watchtower/specs export   # writes packages/web/src/processMap.json
```

`pnpm --filter @watchtower/specs test` fails when the JSON is not the export of the spec, and when a move
or a note names a witness that `process_map.qnt` does not have. Each witness runs the move in its segment, so a
move that a segment drops breaks the check.

A note is a step of a segment that does not change the state, for example `queueHandoff` on `PrOpen`. The
machine lists it on its state, and the page shows it next to the state, not as an arrow. Its witness runs the
step in that state and expects the same state after it. `pr_map` also has `notesListed` in its `inv`: each step that changes a watch and
keeps the PR status of the watch is a note of that status. `NOT_NOTED` lists the steps that are not notes:
`claim`, `markDone` and `reopen`.

Each machine has a module with the witnesses: `run_map` (`base_machine`), `issue_map` (`issue`) and `pr_map`
(`pr`). The module gives each action of the segment step its name (`act`), and keeps the states before the
step (`last`). Its `inv` has `movesListed`: each change of a state is a move that the machine lists for the
action of the step. So a move that a segment adds also breaks the check. A new action of a segment adds its
line to the module of its machine.

## Conventions

- A segment imports the base with `import base.* from "./base"`, and has one state variable,
  `var w: World`. Its `init` is `w' = emptyWorld`, or `emptyWorld` with the start values that the
  segment needs, for example the issues of `implementation.qnt` in Todo.
- The base holds the shared state: `World` and the entity types. A segment that needs a new field
  adds it to `World` and gives it a start value in `emptyWorld`. A segment writes a record with
  `{ ...x, field: value }`, so a new field does not break the other segments.
- An id set is small and fixed (`WATCHES`, `RUNS`, `QUESTIONS`). An entity that does not exist yet
  has the status `NoRun` or `NoQuestion`.
- The state is abstract: no text, and no ids beyond what the rules need.
- Each spec has a header comment: what it models, what it leaves out, and the code that each action
  maps to.
- An action gets its choices as parameters, and `step` picks them with `nondet`. A test then picks
  them by hand.
- The check of an action that a test reads is a `def` (for example `canResume`): `expect` takes a
  predicate, not an action.
- The rules that must always hold are `val`s, and `val inv` combines them with the `baseRules` of
  the base. `quint run --invariant inv` checks them.
- A witness is a `run` test whose name ends in `Test`: a fixed sequence of actions, then `expect` of
  the state that it must reach, and of `inv`. A test can also show that a check stops an action:
  `expect(not(canResume(2)))`.
- A segment that builds on another segment imports it with a name, for example
  `import ask_resume as S1 from "./ask_resume"`, and writes `S1::w'`. It reuses the actions and the
  rules of that segment.
- A gap that the model finds in the code is a test that `expect`s the broken rule, for example
  `expect(not(answerGivenOnce))`, and the rule stays out of `inv`. The fix of the code changes the
  model, and the test then fails.
- A spec that raises an open question gets a comment on the Linear issue of the question. The spec
  does not settle it alone.

## Actors

- The agent of a run: asks questions and ends its turn.
- The runner: claims runs, resumes them on wakeups, and acks the wakeups. Its merge check merges a PR that
  passes the merge rule (ADR 0021).
- The user: answers each question, and marks watches done.
- The overseer: a long-running Claude session that the user starts over SSH and steers. It answers
  questions and decides extractions for the user. It defers an item that needs a person, for
  example a human action or a tech decision that the user owns. It uses the same api as the user,
  so the store records "user" for its answers.
