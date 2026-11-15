# Runner

The runner claims runs and starts and resumes their agents. It runs in the devcontainer, because it needs the repo and the Claude login.

The runner works in the target repo, `WATCHTOWER_REPO`. The `make` targets and the env that the runner uses there are in [target-repo.md](target-repo.md).

## Start

`make up` and `make runner` start the runner. A worktree and a run of the runner are exceptions: see [worktrees.md](worktrees.md). Or start the runner directly:

```sh
WATCHTOWER_TEAM=WT pnpm dev:runner serve  # claim the runs of the team WT, and resume runs on answers
pnpm dev:runner run WT-12 --prompt "..."  # start a watch with a scoping run; the key is optional
```

## The team of the runner

A runner works only for one Linear team, `WATCHTOWER_TEAM`, in one repo, `WATCHTOWER_REPO` ([ADR 0033](adrs/0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md)). `make runner` and `make up` give the runner `WT` when the shell and the command line have no `WATCHTOWER_TEAM`. The runner itself has no default: `cli serve` with no `WATCHTOWER_TEAM`, or with a value that is not a team key of the `Team` schema of the contract, exits 1 with the reason and takes no lease. Only `packages/runner/src/team.ts` reads the variable.

The runner sends its team on each route that keeps one state for each team, or that gives the work of one team: the lease, the runner, checkout, disk and stacks reports, the claim, the wakeups, the lists of the runs, and the cursor, blockers and sync status of the issues. The runner report also has the GitHub repo of `WATCHTOWER_REPO` (null when the runner cannot read its origin), the contract version of the runner, the host and the code version. The host is `WATCHTOWER_HOST` when it is set and not empty, else the hostname, else null. The code version has two parts: the commit, `git rev-parse HEAD` when the runner code is the top of its git checkout, else null; and the digest, the `DIGEST` file of the runner package, else null. The runner reads the host and the code version once at its start. Thus the runner:

- claims, resumes and stale-checks only the runs of the watches of its team, and gets only their wakeups. The api gives the file-extraction wakeup to the runner of the team of the extraction, so that runner files it in Linear.
- syncs only the Linear issues of its team. A synced issue with a previous key of another team sends that key, and the api ends the open watch of the old key. The runner of the old team removes the old key. The two calls can come in either order, and give the same rows: the watched sighting of the ended watch goes, a decided sighting moves to the new key, the new key gets an open sighting when it waits for work, and the children get the new key as their parent.
- makes the Jev hints only of the sightings and the extractions of its team.
- runs the merge queue, the merged-PR check, the merge verdict and the auto-merge only on the open watches of its team. When the PR of a watch merges, the runner of the watch asks the api to file each leftover extraction, also one of another team.
- gives `record_extraction` the teams of `GET /runners` and its own team, as the api takes only these. It reads them before each turn. When the read fails, the tool takes only the team of the runner.

Only the runner of `WT` records release checks (`record_check`), gives a check run its test tools, polls the waiting checks and runs the publish check. A runner of another team does none of these, also in the Watch Tower repo.

`cli run` with no issue starts a chat in the team of `WATCHTOWER_TEAM`, when it is set. A run on an issue goes to the team of the issue.

### The runner rows of the web app

The Dashboard and the Ops page show one runner row for each team of `GET /runners`, in its order. `WT` always has a row. A row has the team, the repo of the runner report, the host, the code, Online or Offline with the last heartbeat, the lease, the turns (see [The forced slot](#the-forced-slot)), the version, then the running runs of an online row, and the checkout, disk and claim lines of the runner of that team. The host is `host unknown` when the report has none. The code is the short commit with a copy button, else `package` and the first 12 characters of the digest, else `code unknown`. A row is Online while a runner holds the lease, else Offline. The last heartbeat is the time of the last take of the lease that held. A row with no heartbeat says `last heartbeat unknown` when the team has a report, else `no heartbeat yet`. After a failed refresh of `GET /runners`, the row says neither Online nor Offline. The running runs of an online row each link to the page of their watch or chat. Ops runs are not in the list: the supervisor runs them ([ADR 0017](adrs/0017-the-web-app-starts-three-fixed-ops-actions-through-a-supervisor.md)). After a failed refresh of the running runs, the row does not show the old list, and says that it could not refresh them. The lease part names the pid of the holder, or says that no runner holds the lease. For a lease that expired, it also gives the end of that lease. A released lease is null in the api and has no end time, so the row gives no time for it. After a failed refresh of `GET /runners`, it says that the lease did not refresh. After a failed first load, the row shows only the team, and the claim line says that it could not load the state of the claim. The version part compares the contract of the runner report with the `contract` of `GET /health`: current, older (with a link to Restart the runner of that team on the Ops page), or unknown. The sections below say "the row of the team" for this row. Scoping and Chats show the checkout part of each row.

With two teams or more, the start form of a chat has a Team picker, `WT` first and picked. A watch on an issue takes the team of the key and has no picker.

## Detach and pid

The runner of make runs detached from the terminal, so a closed terminal does not stop it. Its pid is in `.data/runner.pid`, and a re-run stops the old runner before it starts a new one. A restart stops the runs that are running. The command prints them. For the limit of the agent turns at a time, see [The limit of the turns](#the-limit-of-the-turns). For a worktree and a run of the runner, see [worktrees.md](worktrees.md).

## The limit of the turns

The runner has at most `max_runs` agent turns at a time, plus one turn in the forced slot (see [The forced slot](#the-forced-slot)). A claimed run takes a slot from its claim to its end. A resume turn takes a slot from the start of the resume to its end, also the resume of an interrupted run after a restart. A publish, a send of replies and a filing start no agent turn and take no slot.

Each tick polls the wakeups before it claims. The poll resumes the runner-restarted, usage-limit and drained wakeups first, then the other wakeups, up to the limit. The claim takes only the slots that stay free. A wakeup with no free slot stays pending, the runner logs it once, and a later poll tries it again.

A slot can free while the poll or the claim waits for the api. When the poll leaves a wakeup for lack of a slot, it resumes no later wakeup in that poll, and the claim after it claims only a forced run, into the forced slot. The next poll gives the free slot to the wakeup that waits. Thus the restart, usage-limit and drained wakeups stay first, and a queued run waits for the wakeups. When a claimed run ends, or a resume turn ends with no error, and a wakeup waits for a slot, `serve` starts a tick at once.

A resume can end with no turn or with an error and leave its wakeup pending: the runner cannot read the run, the resume fails, or the run is blocked and the stream of the changes is down. A retry of a blocked wakeup that ends with no turn for another cause also gets this skip. Such an end starts no tick. The next poll skips the wakeup, and so does each poll less than 30 s after the end: the time of the fallback poll of `serve`. Thus the later wakeups and the claim get the slot. A poll that skips a wakeup also skips the later wakeups of its run, so a restart, usage-limit or drained wakeup stays first.

A wakeup whose resume always throws would hold back the later wakeups of its run, so the runner gives it up (WT-707). The error in each write and in the log gets the mask of the secrets of the runner, as a git or gh error can hold a token.

- A chat-reply wakeup whose message is not in the watch or the chat, after a read of the messages that succeeds, gives up at once. The run keeps its status and its error. When an earlier resume of the wakeup set the run running and then threw, and the run still reads running, the runner first puts the run back to its status and its error from before that resume. When that resume read the run as running, the runner does not write the run. The runner acks the wakeup with `delivered: false`, then posts the note "Your message did not reach the agent: <error>". The later wakeups of the run go on in the next poll. A poll that read the pending list before the ack skips the wakeup, so the note posts once.
- Each other throw counts in a series of the wakeup. A throw with the same error as the earlier throws counts up, and a throw with another error starts a new series. A resume that does not throw clears the series. When the series has 5 throws or more, and its first throw is 10 minutes old or older, the next poll gives the wakeup up. The later wakeups of the run go on in the same poll.
- A series give-up first writes the run. A chat-reply wakeup whose change to running succeeded, or whose change to running the api applied with a lost response, reads the run. When the run reads running, the runner puts it back to its status and its error from before that change, as at a stop before the turn. When the run reads another status, for example interrupted after the heartbeat check, or failed after a stop, the runner does not write it. A resume that read the run as running before its change to running has no status to put back, so the runner does not write the run. When that read fails, the next poll tries again. A chat-reply wakeup whose throws came before each change to running leaves the run as it is. Each other wakeup sets its run to failed with the error: a waiting run whose answer or review wakeup gives up would wait with no wakeup. A restart, usage-limit or drained wakeup that cut a chat turn on a waiting run also sets the run to failed. Then the runner acks the wakeup with `delivered: false`, and posts the note "The runner gave up on this wakeup after <n> tries over <minutes> min: <error>." <n> is the count of the series, and <minutes> is the whole minutes from the first throw of the series to the give-up. The api gives the message of a chat-reply wakeup back, so it stays unread and goes to the agent with the next message of the user. Its note thus adds " Your message waits, and goes to the agent with your next message."
- When the ack of a series give-up fails, the wakeup stays pending, and the next poll gives it up again with no new resume. When the ack of an at-once chat-reply give-up fails, the resume throws: the next poll skips the wakeup, and a later resume reads the messages again. When these throws make a series give-up, its note is "Your message did not reach the agent: <error>" with the error of the missing message, as the message does not wait. A poll that stops before the ack sends no ack.
- The note posts only after the ack, so it posts at most once. When the response of an ack is lost but the api applied the ack, the note does not post.
- The series is in memory only. A poll that does not list the wakeup drops its series, and so does a restart of the runner.

A drained wakeup comes from `drain_stop`: the agent stopped its turn at a safe point for a drain of the runner. The error of the run keeps the note of the stop after a `DRAINED` prefix. The drained resume reads the note back from the error (`drainedNote`) and gives it in the prompt. When another write replaced the error, the note is null, and the prompt tells the agent to find the note in its last `drain_stop` call.

A resume that ends at the block of its wakeup, with a live stream, gets no skip. The wakeup waits for a change of the runs, as that change can end the block. Each heartbeat of a running run is a change of the runs. The end of the resume of the blocked wakeup starts a tick at once. In that tick the wakeup waits for the next change, and the later wakeups and the claim get the slot that the resume held.

### The forced slot

Start now on a queued run (`POST /runs/:id/start-now`, on the watch page and the chat page) marks the run forced: the run gets `forcedAt`. The runner has one more slot for each team, the forced slot. A forced run takes a slot of `max_runs` when one is free, else the forced slot. At most one turn runs in the forced slot at a time. A second forced run waits in the queue until a slot of `max_runs` or the forced slot frees. An ops run cannot start now, and a run that is not queued cannot start now.

The claim gives the forced runs first, the oldest `forcedAt` first, then the other runs, the oldest first. When each slot of `max_runs` is taken, or a wakeup waits for one, the claim asks for a forced run only (`forced=true`) and puts it in the forced slot. The wakeup keeps its wait for a slot of `max_runs`.

The force holds for each turn of the run until the run ends: done or failed clears `forcedAt`. When no slot of `max_runs` is free, the poll reads the run of a wakeup once, and a resume of a forced run takes the forced slot when it is free. When the forced slot is busy too, the wakeup waits as a wakeup with no slot.

The force skips only the limit of the slots. A blocker (`heldBy`, ADR 0018), the wait for a check run, a usage-limit pause, a disk hold and a drain still hold a forced run.

The claim reports the turns of the runner at its start and at its end, when they changed: `max_runs`, the active turns, and the turns in the forced slot. The row of the team on the Ops page shows them, for example `6 of 5 turns (1 forced)`, or `4 of 5 turns` with no forced turn. An older runner sends no turns, and the row has no turns part. A released lease keeps the last report, so the row shows the turns only while a runner holds the lease and the last refresh of `GET /runners` did not fail.

### The source of the limit

The limit comes from, in this order:

- `MAX_RUNS=N` on the command line of make or in the env of make, which passes `--max-runs N` to `serve`.
- `max_runs` of the settings of the team: see [The settings of the team](#the-settings-of-the-team). `make runner` with no `MAX_RUNS` passes no flag, so the settings keep the limit across restarts. The runner action of the Ops page runs `make runner` in the env of the supervisor: a `MAX_RUNS` in that env passes the flag at each restart.
- The default, 5, when the team has no settings version.

A `--max-runs` that is not a whole number of 1 or more stops the start: `--max-runs must be a whole number of 1 or more.` The start log has one line `max_runs: N (<source>)`.

A new `max_runs` in the settings applies with no restart. With a higher limit, the runner claims and resumes up to the new limit at once. With a lower limit, no turn stops: the runner starts no new turn, except a forced turn in the forced slot, until the turns are under the limit. With `--max-runs`, a new `max_runs` of the settings does not apply.

## The stop

`make up`, `make down` and `make runner` stop the runner of the checkout with `stop_runner` in the `Makefile`. The stop finds the runner of `.data/runner.pid` and each process whose cwd is `packages/runner` of the checkout and whose command line has `cli.ts serve`. A runner of a worktree has another cwd, so the stop of the primary checkout does not stop it. Of each tree of runner processes, only the top process counts: the script of pnpm (`sh -c`), tsx and node all have `cli.ts serve` in their command line.

- **The running runs.** The stop gets `/runs?status=running` from the api and prints the runs before it sends SIGTERM. jq keeps only the running runs, also from an api that ignores the status filter. It drops the ops runs: the runner does not claim them, so a restart does not stop them. The stop waits `LIST_TIMEOUT` seconds for the answer, 5 by default. When the api does not answer in that time or answers with an error, the stop prints `runner: no list of the running runs: the api did not answer in <LIST_TIMEOUT> s or answered with an error` and goes on with the stop. On SIGTERM, the runner interrupts its running runs, and a runner resumes them later. A run that the restart cut before its agent started has no Agent SDK session to resume: the runner puts it back in the queue with no error, and a claim starts its first turn. The interrupts of its claims count toward `INTERRUPT_LIMIT`. A resume turn that the stop catches before the agent starts does not start: the run goes back to its status from before the turn, and its wakeups stay pending. An interrupted run is interrupted again.
- **A session of the runner only.** The session of the pid file, and a session whose leader is the top runner process or its parent (pnpm), holds only the runner: setsid started it for the runner. SIGTERM goes only to the leader. pnpm gives it to the runner, and a second SIGTERM would kill the runner before it interrupts its runs. The stop waits until the session exits. After `STOP_TIMEOUT` seconds it sends SIGKILL to the session, and it waits up to 1 s more. pnpm runs the script in a process group of its own, so the wait and the SIGKILL go by session, not by group.
- **A session of another process.** A runner that started in a terminal has the session of the shell of the terminal. A session whose leader exited can hold other processes. A session without a terminal whose leader is alive and is not the top runner process or pnpm is the session of another process, for example a shell that started the runner in the background. In each of these sessions, the stop does not touch the leader. It sends SIGTERM to the process group of the top runner process, waits, and then sends SIGKILL to the top process and its children only. When the top process does not lead its group, or the group is the group of the make shell, only the top process gets SIGTERM. SIGTERM to the pnpm script only does not stop the runner: the script does not give it to tsx (WT-436).
- **A pid of a new process.** A pid can go to a new process after the runner exits (WT-495). The stop records the start time of each pid (field 22 of `/proc/<pid>/stat`) when it first finds it, and signals a pid only when the start time is the same. The process of the pid file is the runner only when it started at or before the mtime of the file, plus 1 s for the 1 s resolution of btime and the mtime.

`STOP_HOOK`, when it is on the command line of make, is a shell file that the stop sources after the scan. `test/make.sh` uses it.

## The drain

`make runner` and `make up` drain the runner before the stop ([WT-818](https://linear.app/vibegarage/issue/WT-818), [WT-847](https://linear.app/vibegarage/issue/WT-847)), so that the restart does not interrupt the runs mid-step. They run `cli drain` in `packages/runner`, with the team of `WATCHTOWER_TEAM` and the api of `WATCHTOWER_API_URL`. It prints each line with `drain:` to stdout:

1. It reads the lease of the team (`GET /runner`). When no runner holds a lease that has not expired, or the read fails, for example when the api does not answer, it says why and exits 0: the restart runs at once.
2. It lists the running runs of the team that are not ops runs. When there is none, or the list fails, it writes no record, says why and exits 0.
3. It writes the drain record (`PUT /runner/drain`) with the runner of the lease and no ops run. That runner then claims no run and resumes no run. Its running turns go on, and it asks each of them to stop at a safe point (see the drain request below). When the write fails, for example with a 4xx error or no answer, it says why and exits 0. It sends no removal: it does not know the `since` of a record that the api stored and then did not answer, and a removal with no `since` removes each record of the team, also the record of another drain. That record ends at its `until`, `DRAIN_MS` (20 minutes) after its `since`.
4. Each 5 s it reads the record and the running runs. It ends when no run of the team other than an ops run is running (`The drain ended: no run is running.`), at `until` of the record, 20 minutes after the write (it lists the runs that are still in a turn: the restart cuts them, and each one resumes after it with a `runner-restarted` wakeup, unless it reached the limit of interrupts in a row, `INTERRUPT_LIMIT`: then it fails. A run that the restart cut before its agent started goes back to the queue), when the record is gone, for example after "Go on now" on the Ops page (`A person ended the drain.`), or when another drain replaced the record (`Another drain replaced the drain record.`). A read that fails gets a new read, until `until`. For each run that leaves the list, it reads the run. A run that is `interrupted` with the error of `drain_stop` stopped at a safe point: the drain says `Stopped at a safe point: <run>. Note: <note>`. A run that ended its turn another way, or a read that fails, gets no line. When the record is gone or replaced, the drain reads the running runs once more before it ends, so that a run that stopped in the last 5 s gets its line. When the list fails at `until`, the drain uses the last list: it reads each run of that list and says each run that stopped at a safe point. It lists only the runs that the read gives as `running`, and the runs that it cannot read, as runs that were in a turn at the last read. The summary of `op_execute` then says that the drain had no list of the running runs.
5. It removes the record (`DELETE /runner/drain?since=`), with the `since` of the record that it wrote, unless the record is gone or another drain replaced it, and exits 0. The api removes the record only when the `since` is the same, so a newer record of another drain stays. Then the stop runs.

Ctrl-C during the drain removes the record and exits 130: make stops, and the runner does not stop or restart. SIGTERM does the same and exits 143. SIGHUP, for example when the terminal closes, does the same and exits 129. A signal that comes after the end of the drain, while the drain removes the record, also exits with its code, and the runner does not restart. The exit code is the code of the first signal. A second signal does not stop the removal of the record. A signal during the write first waits for the answer to the write, so that the write does not store the record after the removal. When the write stored the record, the drain then removes it with its `since`. When the write fails, the drain sends no removal, as in step 3.

No drain runs with `DRAIN=0` (`make runner DRAIN=0`, `make up DRAIN=0`), with `WATCHTOWER_RUN`, or when no runner of the checkout runs, for example in a worktree with no runner. make then prints `runner: no drain` and the reason. `drainRunner` of `packages/runner/src/drain.ts` does steps 1 to 5.

### The drain request

While a drain record names the runner and its `until` has not passed, the runner asks each running turn of a non-ops run to stop at a safe point ([WT-847](https://linear.app/vibegarage/issue/WT-847)). A PostToolUse hook adds the drain request to the result of the next tool call of the main agent, as `additionalContext`, once per turn. A tool call of a subagent gets no request. A streamed user message cannot reach a turn that runs: it waits until the turn ends. The request gives the safe point of the kind of the run (`drainRequest` of `packages/runner/src/prompts.ts`):

| Kind | Safe point |
| -- | -- |
| scoping | The drafts that changed are saved |
| dev, handoff, merge, answer | No merge in progress. The changes are committed on the branch, with no push. The note names the step |
| check | Nothing to save. The note names the checks left |
| chat | The reply is done |

The agent then calls the tool `drain_stop` with a note: where the work stopped and the next step. The note goes to the messages of the watch or the chat, and the turn ends. The run is `interrupted` with a `drained` wakeup, and its error keeps the note. The `INTERRUPT_LIMIT` count skips a `drained` wakeup, and it does not start the count again. With no drain record of the runner, `drain_stop` refuses, and the turn goes on. An agent whose work ends first (done, a question, a hand back) ends its turn as usual.

While the drain record names the runner, the poll resumes no `drained` wakeup. After the restart, or after the record goes with no restart (a stop of the ops run, Ctrl-C, a failed step), the poll resumes the `drained` wakeup first, as it does a `runner-restarted` wakeup: the same session, with the drained prompt and the note. A run that is still in a turn at `DRAIN_MS` did not stop: the restart cuts it, and it resumes with a `runner-restarted` wakeup. That interrupt counts toward `INTERRUPT_LIMIT`, so a run that reached the limit of interrupts in a row fails and does not resume. A run at a question (`waiting`), a queued run and an ops run get no request, and the drain does not wait for them.

## The runner lease

One runner of each team works at a time: the runner that holds the runner lease of its team (`PUT /runner/lease?team=<team>`: the api gives 400 when the query has no team). The holder renews the lease each 10 s at most, also during the work of a tick, so that a slow poll or claim does not let the lease end. The api sets the end of the lease to the time of the renew plus `LEASE_TTL_MS` (60 s). A take that holds also sets `heartbeat_at` to the time of the take: the renew of the lease is the heartbeat of the runner. A 409 and a release keep `heartbeat_at`. A runner that does not hold the lease waits, and takes it when the holder releases it or when it ends. A runner that sees that another runner took its lease stops, and exits 1. A renew during a poll that sees that another runner took the lease stops the wait for the poll at once, also when a call of the poll does not answer. When that call answers later, the poll starts no resume, publish, send of replies, filing, ack or interrupt of a stale run.

A runner that does not reach the api cannot renew. The turns of its runs go on until the abort deadline: `LEASE_TTL_MS` after the request of the last renew that held the lease. The runner counts the deadline on the monotonic clock, so a change of the system clock does not move it. The api gets each request after the runner sends it, so the deadline comes before the end of the lease on the api. At the deadline, the runner aborts each turn in progress, as a stop does, and claims and resumes nothing until a renew holds the lease again. A claim in progress at the deadline starts no next claim. A poll in progress starts no work at its next check: no resume, publish, send of replies, filing, ack, stop of a run or interrupt of a stale run. Its wakeups stay pending. The disk, checkout and stacks jobs send no disk, checkout or stack report in that time, and the next disk check after it reports again. The work that started before the deadline goes on. A renew that holds the lease again ends the lapse, and the poll and the reports go on. A turn that begins in that time is aborted at once. `.data/runner.log` says when the runner aborts its turns and when a renew holds the lease again. Thus no second runner takes the lease, finds the runs stale, and resumes them while their agents still run (WT-589).

The claim, the change to running, the end of a turn and its interrupt carry the runner of the lease (`runner`). The put back of a run after a stop before its turn also carries it. The supervisor sends its own ID in the same calls. The api keeps the runner of the turn of each run: the claim and a change to running set it, a change to `queued` clears it, and the end of a turn keeps it. An interrupt, or a change to `waiting`, `done` or `failed`, that carries another runner gets 409 `the turn of the run is of another runner`, and the run does not change. Such a change of an interrupted run also gets this 409 when it carries a runner: the heartbeat check interrupted the turn, and the `runner-restarted` wakeup stays pending. Thus a late end of a turn that a runner aborted does not write over the turn of the runner that resumed the run, or over the end of that turn. The runner logs the 409. The heartbeat check, the user and the other callers send no runner, and the api does not check them.

The user can stop a running, waiting or interrupted run that is not an ops run (`POST /runs/:id/stop`). In one write, the api fails the run with `Stopped by the user.` (`Stopped by the overseer.` for a stop of the overseer, ADR 0040), sets `stoppedAt`, acks each pending wakeup of the run except `file-extraction` and `send-replies`, and adds one `run-stopped` wakeup. Each wakeup that the stop acks gets `delivered: false`, because no agent got it: the message of a `chat-reply` goes to a later run of the watch. While a publish of the draft of the run waits for the runner (a pending `scoping-complete` wakeup of the run), the stop gets 409 `a publish of the draft waits for the runner`, and the run does not change. `stoppedAt` is a lock: these writes get 409 `the run is stopped`, also with the runner of the turn:

- a PATCH of the run with a status or an error
- a heartbeat
- a publish of the draft of the run
- a question of the run
- a finding of a review whose reviewer run is the stopped run

A stopped run gets no wakeup that starts a turn. An answer to an open question of a stopped run is stored, and resumes no run. Thus the open question of a stopped run does not block Mark done of the watch. An open finding of a review whose reviewer run is stopped does not block Mark done, because no verdict comes from that run. An open finding blocks Mark done only in the newest round of its PR: a later round on the same repo and PR replaces an earlier round, as in the merge check. The repo matches with no regard to letter case, and the order is the order of `GET /reviews` (`createdAt`, then `seq`). Thus a round that a failed run or `hand_back` leaves open stops blocking after a later round on the PR.

The runner ends the work on a stopped run, and only on that run (WT-698). The env of each agent session has the marker `WATCHTOWER_RUN_ID=<run id>`, and each process that the agent starts inherits it, also after `setsid` or `nohup`. The poll handles a `run-stopped` wakeup before the other wakeups of its run, also during a usage-limit pause or a disk hold. The runner aborts the setup or the turn of the run with `Stopped by the user.`, then kills each process whose `/proc/<pid>/environ` has the marker of the run: SIGKILL, then a scan again, at most 20 scans 100 ms apart. When the setup or the turn ends, it kills again. The abort does not stop a setup step that runs, such as `make worktree`, `git fetch` or the check of the live worktree: the step goes on until it ends, and the kill does not reach its processes, because they do not have the marker. `make worktree` ends at 10 min at the latest (`WORKTREE_TIMEOUT_MS`): then the runner kills it and its child processes. The end of the turn and the setup write no status and no interrupt, also when the stop comes after the query ended, and the end of the turn does not move the issue to In Review. A change to running of a resume that gets 409 `the run is stopped` acks the wakeups of its batch, and no turn starts. A heartbeat that gets this 409 stops the run as the wakeup does, and a later poll acks the wakeup. When processes of the run are left after the scans, `.data/runner.log` gives their pids, and the wakeup stays pending for the next poll. Else the runner acks it and logs the count of the killed processes. The scan does not find a process that clears its env (`env -i`, `sudo`), or a process that is not dumpable, such as `ssh-agent` or `gpg-agent`: the same uid cannot read its environ. The kill does not stop the stack of the worktree: the sweep of the stacks stops it.

After the abort of the turn, a tool of the run makes no call to GitHub, Linear or the api, and gives the tool error `The run stopped: <reason>.` A call that started before the abort runs to its end. A push of a tool that waits in the queue of the fetches at the abort makes no call. `search_web` starts no search after the abort. The abort stops a search in flight: the session, its fetches and its Jev calls. That search started before the abort, so it ends as a call in flight does, and records the stopped search in the store (WT-711).

The change to running also carries the first wakeup of the batch (WT-468). After a lost response, the runner sends the change again, and the api gives the run as it is for the same wakeup and runner. Thus one turn starts. When another process acked the wakeup, the change gets 409 `the wakeup is not pending`. Then no turn starts, and the runner acks nothing. `.data/runner.log` says `<reason> <refId>: the wakeup is not pending. Run <id> does not resume for it.`

## Env

The runner gets its env from the shell, and `serve` needs `LINEAR_TOKEN` and `WATCHTOWER_TEAM` (see [The team of the runner](#the-team-of-the-runner)). The compose project name and the API port come from `.env`, also when the shell sets them, so a worktree stack does not take over the primary one. The token of the shell wins over the token of `.env`, as it does for compose.

## The instruction bundle

Each turn loads the skills, the bindings and the scripts of its run from the store, not from the checkout ([ADR 0034](adrs/0034-the-store-holds-the-instructions-of-the-runs.md)). Each turn loads the bundle of the team of the runner (see [The team of the runner](#the-team-of-the-runner)). The start log names the team.

Before the agent starts, the turn reads the current version of the bundle of the team (`GET /teams/:team/bundle`), writes it to a new directory, and records the version on the run. The directory is the plugin `wt` of the session, so `/<name>` of a skill of the bundle is `/wt:<name>`. The turn writes only the files of `docs/skills/`, `docs/agents/` and `scripts/`. It skips each other file, for example `hooks/hooks.json` or `.mcp.json`, and logs it: Claude Code loads such a file as a part of the plugin. The runner writes its own `.claude-plugin/plugin.json`.

The directories are in the bundle root: `<tmpdir>/watchtower-bundles/<hash of the checkout of the runner cli>`. Each turn has its own directory, and the end of the turn removes it. The runners of one checkout share the root. When a runner first holds the lease, it removes each directory that is left in the root, for example after a crash. A runner that waits for the lease removes nothing. Each turn waits for that removal before it writes.

When the runner cannot read or write the bundle, the agent does not start. The run fails with the error, and a turn that keeps the run waiting leaves it waiting. A handoff run or an answer run also fails when the version does not have a skill of the run. The runner does not use the files of the checkout instead.

The session lists only `wt:` skills. A handoff run lists the skills of its shape, a handoff run with no shape the skills of `/wt:handoff-pr`, an answer run `answer-pr` and `grill-pr`, and each other run each skill of the version. The skill gate denies each other Skill call, also a skill of the target repo with the same name, in the main agent and in each subagent. A prompt `/<name>` runs a skill with no Skill call, so the gate does not see it. So the settings of each session turn off with `skillOverrides` each skill of `.claude/skills/` and each command of `.claude/commands/` in the checkout of the turn. A command in a subdirectory has the name `<dir>:<name>`. Claude Code then refuses a prompt `/<name>` of such a skill, and a name that is off does not turn off `wt:<name>`.

## The update of the primary checkout

The runner fast-forwards its primary checkout to `origin/main` once each minute, and before a run that starts there ([ADR 0013](adrs/0013-merge-runs-and-the-update-of-the-primary-checkout.md)). It skips the update when the checkout:

- is on another branch
- has changes to tracked files
- has commits that `origin/main` does not have
- has a compose stack up
- has a run in a turn.

`.data/runner.log` says why, once for each reason. The runner also reports each update to the api, with its team. The row of the team on the Dashboard, the Ops page, Scoping and Chats shows the commit of the checkout, or how far it is behind `origin/main` and why the runner did not update it. With no report for 5 minutes, the row says so. The update moves only files: it restarts neither the runner nor a stack. A restart is `make runner`, or the runner action of the supervisor: see [supervisor.md](supervisor.md).

## The disk hold

Before each claim, and before it resumes a run on a wakeup, the runner reads the free space of the disks of `/var/lib/docker` and `/`. When one disk has less than `WATCHTOWER_DISK_MIN_FREE_GIB` GiB free (default 5, 0 holds no run), the runner claims no run and resumes no run. The wakeups stay pending, and the runs that run go on. A publish and the filing of an extraction go on, because they write only to Linear.

A disk that the runner cannot read does not hold the runs. When the statfs of a disk does not answer in 10 s, the runner stops the read and shows a disk error. `.data/runner.log` says when a hold starts and ends. The row of the team on the Dashboard and the Ops page shows the free space of each disk, why no run of that team starts, and an error of a disk. With no report for 5 minutes, the row says so. The page of a watch shows the hold of the team of the watch. The Questions inbox shows the hold of each team that has an open question, with the team in the line.

When `/var/lib/docker` is low, the runner runs the prune script of the runner package, `packages/runner/bin/prune` (see `docs/stack.md`), in the background. The script is the recipe of `make prune`, so a runner from the package can prune also when `WATCHTOWER_REPO` has no `make prune`. It runs in the `bin/` directory of the package, with no `WATCHTOWER_RUN` and the default `PRUNE_AGE`. The poll does not wait for it. The prune touches no running container, named volume, image or bind mount. So it is safe while the agent stacks build and run. With `WATCHTOWER_DISK_MIN_FREE_GIB=0`, no prune runs.

After the prune, `.data/runner.log` has its exit code and the end of its output. Then the runner checks the disks again, and the hold ends when the disk has space. While a prune runs, and for 1 hour after it ends, the runner starts no other prune. A low `/` starts no prune, because the prune frees only the docker disk. A person can still run `make prune`, which calls the same script.

When the prune does not end in 30 minutes, the runner kills it. A full docker disk can make dockerd hang. The log then has exit code 124, and the runner checks the disks again.

When the runner stops, it kills the prune and the docker command that the prune runs. A SIGKILL of the runner does not kill the prune at once. The prune stops at its next line of output, because no process reads its output. A prune that hangs on dockerd writes no line, so it runs on with no time limit. The next runner can then start a second prune beside it.

## The sweep of the stacks

The runner stops the stacks that no run needs, and removes the worktrees of the done watches. It sweeps when it starts, and then at most once in 5 minutes. Only the runner that holds the lease sweeps. Only the primary runner sweeps: a worktree runner (`make up WORKTREE_RUNNER=1`) reads the api of its worktree, not the runs of the primary runner, so it does not sweep. When `WATCHTOWER_REPO` is the checkout of the runner, for example when `WATCHTOWER_REPO` is not set, the runner does not sweep and logs one line: the `.worktrees/` of that checkout holds the worktrees of a person. Then the runner removes no worktree. `WATCHTOWER_STACK_CLEANUP=0` turns the sweep off.

After a `make down` that exits 0, or when the sweep skips the stack, the sweep removes the worktree with its `.data/`. It removes the worktree only when the worktree holds no work that is not pushed: a change to a tracked file, an untracked file that git does not ignore, or a commit on no branch of `origin`. Else the worktree stays, also when it is locked or is not a worktree. The next sweeps run only the checks there, with no `make down`, so a stack that a person starts in the worktree runs on. When the checks pass, the sweep runs `make down` and the removal in the same sweep. See [worktrees.md](worktrees.md#remove-a-worktree). The rules of the sweep are in [ADR 0022](adrs/0022-the-runner-stops-the-stack-and-removes-the-worktree-of-a-done-watch.md).

- First, `docker compose ls -a` lists each compose project, one time for each sweep.
- For each directory in `<WATCHTOWER_REPO>/.worktrees/` whose name does not start with a dot, the sweep finds the newest run that has the directory as its worktree. When the watch of that run is done, and no run of the worktree is queued or running, the runner runs `make down` in the worktree. A queued run has no worktree: such a run of the issue of the directory (`WT-5` for `.worktrees/wt-5`) counts as a run of it. A running run of an issue has no worktree from its claim to its start, and `make worktree` can give it a directory of another name. Such a run counts as a run of each directory, unless its kind has no worktree (chat, scoping, ops, review). A directory with no run, or with an open watch, stays as it is.
- The sweep skips the stack when `docker compose ls` has no project of the worktree: no stack runs there. It also skips the stack when `WATCHTOWER_REPO` is not in stack mode (`worktree`, `up` and `down` in its Makefile, see [target-repo.md](target-repo.md)), and logs that once. Then the sweep runs no `make down`, and removes the worktree when the checks pass. When `docker compose ls` fails, the sweep logs it once, runs `make down` in each worktree of a done watch, and stops no orphan stack.
- Just before each `make down`, the sweep reads the runs and the watches again. After the `make down`, it reads them again, and then the removal runs the checks again. The reads, the `make down` and the removal run in one slot of the serial queue of `make worktree` (ADR 0022). So a `make down` or a removal and a `make worktree` never run at the same time. The `make worktree` of a run that the runner claims after the read waits for the end of the slot. A later slot reads the claimed run, and runs no `make down` and no removal. A turn that resumes in a worktree, and a send of a reply round, wait for the end of the slot of the sweep that runs, because that slot can have read the runs before the change to running. The turn does not wait for a `make worktree` of another worktree in the queue, or for a slot of the sweep that has not started: such a slot reads the run as running, and runs no `make down` and no removal in its worktree.
- When a run does not parse, the sweep logs it once, and runs no `make down` and no removal in that sweep. It still stops the orphan stacks.
- When the working directory of a project of `docker compose ls` is in `<WATCHTOWER_REPO>/.worktrees/` and does not exist, the runner checks again that the directory does not exist, and runs `docker compose -p <project> down -v`. The check and the `down -v` run in one slot of the same queue. A project outside `.worktrees/` stays as it is. A project whose `make down` exited 0 in the same sweep is not an orphan, also after the removal of its worktree.
- After the removals and the prune, the sweep clears the cwd (`PATCH /runs/:id` with `{ cwd: null }`) of each done or failed run whose cwd is a worktree in `<WATCHTOWER_REPO>/.worktrees/` that is gone. So the run card shows no command whose `cd` fails. The writes run in one slot of the same queue, after a fresh read of the runs: a run that resumed after the first read keeps its cwd. The pass skips a run that does not parse. When the read fails, the pass writes nothing. The pass stops at the first write that fails, and logs it once. The next sweep tries again.

The sweep never stops the project of the main checkout of `WATCHTOWER_REPO`, or the project of the checkout of the runner cli. Each command runs with no shell, and without `COMPOSE_PROJECT_NAME` and `COMPOSE_FILE`: `make down` takes the project of the `.env` of the worktree. `make down` runs with `WATCHTOWER_RUN=1`: it then stops only the stack (`docker compose down -v`), not a runner of the worktree. Each command of the sweep runs without the tokens of the runner ([target-repo.md](target-repo.md#targets-and-env)). A `make down` or an orphan `down` that does not end in 2 minutes is killed.

`.data/runner.log` has one line for each stack that the sweep stops, with the project. A command that fails logs one line with the end of its output, with each token of the runner masked, and the next sweep tries again. The runner masks the output before it cuts the end, and drops the text up to the first space of the end: a cut does not leave a part of a token in the log. The same line logs once. After a `make down` and a removal that succeed, the sweep does not run them again for that worktree until a new run of the worktree, or a restart of the runner. When the runner stops, it kills the command of the sweep, also the delete of the removed worktrees. The next sweep deletes the rest.

## The report of the stacks

The runner reads the compose stack of each worktree in `.worktrees/` of `WATCHTOWER_REPO`, and sends it to the newest run of that worktree with `PUT /runs/:id/stack` (`packages/runner/src/stack-report.ts`). So a stack that stays up after its run ends still shows. The report runs when the runner starts, and then at most once in 30 seconds. The rules are in [ADR 0010](adrs/0010-the-runner-reports-the-stacks-of-its-runs.md).

- The project is the value of `COMPOSE_PROJECT_NAME` in the `.env` of the worktree, read as `env_of` of the `Makefile` reads it: the last line of the key wins, and `export`, spaces around `=`, `:`, quotes and ` #` comments are not part of the value. The runner reads its services with `docker compose -p <project> ps --all --format json`, with cwd `/` and a timeout of 30 seconds. For the snapshot, it also runs `docker compose ls -a`. It runs no other Docker command.
- A worktree with no project in its `.env` gets a report with the error `the worktree has no compose project`, and no Docker command. A `ps` that fails gives a report with no services and the first line of the error.
- The report gives the pid of `.data/runner.pid` of the worktree when that process is alive and started at or before the mtime of the file, plus 1 s. Else the pid is null: after a crash, the system can give the pid to a new process (WT-495). The check uses the rule of `runner_pid_file` in the `Makefile`, and `op_check` uses the same check.
- When the directory of the newest run of a worktree is gone, and its last report has a running service, the report says `the worktree is gone`.
- When a run does not parse, it can be the newest run of a worktree, so the report sends no `PUT`. `.data/runner.log` says once which runs do not parse. When `.worktrees/` does not read, and the cause is not a missing directory, the report sends no `PUT` to a run and no snapshot, and `.data/runner.log` says it once. A missing `.worktrees/` has no worktree.
- When `WATCHTOWER_REPO` is not in stack mode, the runner sends no report to a run. The snapshot is the same as in stack mode. See [target-repo.md](target-repo.md).
- The report never reports the project of the main checkout or of the checkout of the runner cli. When `WATCHTOWER_REPO` is the checkout of the runner, the runner reports no stack to a run, sends only the snapshot, and logs one line.
- The report only reads, so it runs also with `WATCHTOWER_STACK_CLEANUP=0` and in a worktree runner. Only the sweep stops a stack.

### The snapshot of the worktree stacks

In each pass, the report also sends one snapshot of all the worktree stacks of the host to `PUT /stacks`. A stack with no run is in it, for example the stack in a worktree of a person. The rules are in [ADR 0032](adrs/0032-the-runner-reports-each-worktree-stack-of-the-host-in-a-read-only-snapshot.md).

- The runner lists the compose projects with `docker compose ls -a --format json`, with cwd `/` and a timeout of 30 seconds. A project is in the snapshot when its working directory is in `<repo>/.worktrees/<name>`, or in a subdirectory of it. The stack has the newest run of the worktree `<name>`, as the report to a run finds it, else no run.
- A project in `.worktrees/` of the checkout of the runner cli is in the snapshot, with no run.
- The project of the main checkout, the project of the checkout of the runner cli, a worktree whose name starts with a dot, a project in another directory, and a project from stdin are not in the snapshot. The directory of a project from stdin is not known: `docker compose ls` gives `-` as its compose file.
- When the worktree directory is gone and `docker compose ls` still lists the project, the stack is in the snapshot with its services and no run.
- The snapshot and the report to a run share the read of the services: a pass runs `docker compose ps` once for each project. A `ps` that fails or times out gives the stack no services and the first line of the error.
- When `docker compose ls` fails, times out or gives no JSON, the snapshot has no stacks and the first line of the error. The report to a run goes on.
- When a run does not parse, or the runs do not load, the pass sends no snapshot. When `.worktrees/` does not read, and the cause is not a missing directory, the pass also sends no snapshot: a stack of a live run would show with no run. The report to a run and the snapshot use the same read of `.worktrees/` in a pass. When `WATCHTOWER_REPO` is the checkout of the runner, the pass sends the snapshot, and no stack has a run.
- A failed `PUT /stacks` logs one line once in `.data/runner.log`. The next pass sends a new snapshot. When the runner stops during a pass, the pass runs no more command and sends no `PUT`.

## The claim backoff

The runner stops the claims and tries again after 1 minute when:

- a claimed run has no readable ID
- the claim response body cannot be read as JSON
- the api has another contract version.

Each stop in a row doubles the wait, up to 1 hour. A version stop and a stop for an unreadable claim each have their own series. The row of the team on the Dashboard and the Ops page shows the stop, its cause and the next try.

Before each claim, the runner reads `GET /health`. When its `contract` is not the `CONTRACT_VERSION` of the runner, the runner stops the claims, and the row of the team says that the runner has an older contract, with a link to Restart the runner of the team. In `WT`, the reason of the stop says to run `make runner` or the runner action of the Ops page. In a project devcontainer, it says that the supervisor installs the runner package of the api when no run of the team runs, or to run the runner action of the Ops page (`PROJECT_CONTRACT_STOP`). The api reloads the contract after a checkout update, and the runner does not. An api that does not answer in 5 s, that answers with an error, or that sends no version, does not stop the claims. At the next try, when the two versions are the same, the stop clears and the runner claims. When the runner cannot read the version at the next try, it claims, and the stop stays until the claim gives a readable run or no run. `.data/runner.log` says once that the runner cannot read the version, and says it again only after a read that succeeds. The version is a hash of the JSON Schema of each contract schema. The function of a refine or of a transform is not in the JSON Schema, so a change to it does not change the version. The version covers only the schemas: a shared constant such as `LEASE_TTL_MS` is not in the version, so a change to it does not change the version.

The supervisor reads the version before each claim of an ops run, and it does not stop the claims: see [supervisor.md](supervisor.md#the-contract-version).

## A running run that the contract cannot read

A run can have a kind or a field that is newer than the contract of the runner. A newer runner on the same api can read and run it. Thus the runner does not interrupt or fail a running run that it cannot read and did not claim. It does not resume such a run, and does not ack its wakeups, so the wakeups stay pending. `.data/runner.log` says once for each run that the runner skips it. The runner skips an ops run with no log: the supervisor checks the ops runs.

The supervisor does the same for the ops runs. It skips the wakeups of an ops run that it cannot read, and goes on to the next wakeup or the claim. At each tick it reads again each skipped run that has a pending wakeup. When the run reads, its wakeups go on.

The check of the queue skips a queued run that the runner cannot read: the runner cannot read its hold. The order of a dev run reads the other runs of the issue and of its blockers. An unreadable run counts there as a dev run when its raw kind is `dev` or missing and its raw branch is a string. The order then uses its raw branch and base. An unreadable run also counts as an active dev run of a blocker when its raw kind is `dev` or missing and its raw status is `queued`, `running`, `waiting` or `interrupted`.

## A resume on a closed issue

The claim reads the live issue in Linear before the first turn. The claim of a handoff, merge or answer run on a closed issue fails the run with the error `<key> is <status>. A <kind> run needs an open issue.`, before it makes a worktree or starts a turn. A scoping run on an issue, and a dev, handoff, merge or answer run, read the issue again before each resume turn. When the issue is closed (Done, Canceled, or an issue with a close time), the runner starts no turn. A chat message gets a note in the chat, and the run keeps its status and its error. Any other wakeup fails the run with the error `<key> is <status>. A <kind> run needs an open issue.` The same write answers each open question of the run from watchtower, with the note of the refusal and `No run reads this answer.`, and adds no wakeup. Thus the open question does not block Mark done of the watch, as for a stopped run. While the run is running, the wakeup stays pending, and the runner reads the issue again when the run stops. When the read of Linear fails, the wakeup stays pending, and a later poll tries it again. `.data/runner.log` logs the failed read once for each wakeup. When the read error lasts, for example on an issue that Linear purged or that the token cannot read, the runner refuses the wakeup as for a closed issue, with the error `<message>. A <kind> run needs an issue that the runner can read.` A bad token or a limit of the Linear plan is not a lasting error of the issue: the wakeup waits.

## The usage-limit pause

When a turn stops at a Claude usage limit, the run is interrupted with a usage-limit wakeup. The wakeup is due at the reset: the `resetsAt` of the Agent SDK, or 15 minutes from now when the SDK gives none or one less than 1 minute ahead. Until then, the runner claims no run and resumes no run. A publish and the filing of an extraction go on. A restart of the runner keeps the pause, because the runner reads it from the pending wakeups. The row of the team on the Dashboard and the Ops page shows the reset time.

## Merge runs and handoff runs

Once each minute, the runner queues a merge run for each watch whose open PR has the base `main` and is behind `origin/main`. It queues a maximum of one run for each commit of `origin/main`, and a maximum of 2 at a time.

When a dev run ends done with a PR, the runner queues a handoff run on the same watch. The handoff run works on that PR, in the worktree and on the branch of the issue. The runner queues one handoff run for each PR of the watch. When the queue fails, for example because a merge run was queued first, the next merge run that ends done queues the handoff run of a PR that has none, when its dev run ended done and the PR is open on GitHub. After a merge run, a failed handoff run of the PR also counts: the user or the overseer starts the handoff again.

## The merge check

Once each minute, the runner checks each open watch with a PR that is not merged and no active run (`packages/runner/src/merge-check.ts`, [ADR 0021](adrs/0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md)). It reads the PR from GitHub: its state, draft flag, base, head, `mergeable` value, the checks of the head and each file that it touches.

A rename gives the old path and the new path. A check is a job of one workflow, or a status context. A check keeps its newest run, and a run that is not complete makes the check pending. The default branch of the repo is the only base that merges. The runner keeps the current name and the default branch of each repo for one hour, and reads them again after a failed merge. It does not keep a 404 of the repo: the next check reads again.

The runner also reads the newest review round of the PR, the reviewer run of that round and the open questions of the watch. When the PR head is not the head that the round covers, the runner reads the commits after the round with git in its checkout. A merge of the base with no change of its own does not hold the PR. When git does not find the commits, or finds a commit with changes of its own, the runner fetches origin one time for each pair of heads and reads them again: the checkout can have an old PR head or an old base. When the fetch or git fails, the runner logs the error and the PR holds. After a failed fetch, the next check fetches again. After a failed read of git, the next check reads git again. For a PR of another repo than its checkout, by the current name of the repo, the runner does not read git, and the PR holds. A failed read of that name logs, and the PR holds. Then it runs the merge rule and stores the verdict on the watch. The watch page shows the verdict and its reasons.

- A PR that GitHub gives as closed gets the verdict `hold`, with the reason "the PR is closed". The runner does not merge it.
- A verdict that is the same as the stored verdict writes nothing.
- On `merge`, the runner stores the verdict first. Then it reads the watch again: when a run of the watch is active, or the watch has another PR, it merges nothing. Else it merges the PR with a merge commit, with its own `GH_TOKEN`, only at the head that it read (`--match-head-commit`). The merged-PR check then ends the watch ([ADR 0016](adrs/0016-the-merge-of-a-pr-files-the-leftover-extractions.md)).
- When the head moved after the read, GitHub refuses the merge. The runner logs it and reads the PR again on the next check.
- When the merge fails for another reason, the runner logs the error, and the verdict becomes `hold` with the error as its reason. Until the head moves, the PR is closed or the runner restarts, the hold stays the verdict at that head: the runner does not try the same merge again, and a `wait` does not replace the hold. When the write of the hold fails, the next check writes it.
- A failed read from GitHub or the API logs one line and keeps the stored verdict. A check that the token cannot read (403) is a failed read: it never counts as no checks.
- With `auto_merge: never`, the check stores the verdict, and nothing merges.

The token of the runner needs read access to Actions and Commit statuses, and write access to Pull requests and Contents for the merge. The merge check reads the runs of GitHub Actions and the commit statuses of the head of the PR with REST. A fine-grained token has no Checks permission, so the check does not read the check runs of `statusCheckRollup`.

## The publish check

Once each minute, the runner of `WT` publishes each `done` release that has no `publishedAt` (`packages/runner/src/publish-check.ts`, [ADR 0026](adrs/0026-the-runner-process-publishes-each-done-release-to-github-and-linear.md)). It reads `GET /releases?unpublished=1` and publishes each release, oldest first. It runs `gh` in the checkout of the runner cli, not in `WATCHTOWER_REPO`, with the `GH_TOKEN` of the runner. It writes Linear with the `LINEAR_TOKEN` of the runner. It reports each step with `PUT /releases/:id/publish`. A worktree runner publishes no release: it has its own database, and it logs one line at its start.

- **The GitHub release.** `gh release create release-<N> --repo <owner/repo> --target <sha> --title release-<N> --notes <notes>`. The repo is the GitHub repo of `origin` of the checkout, not the repo that `gh` picks. The notes have one line for each PR, `#N title (ISSUE-KEY)`, then one line for each commit with no PR, `<12-char SHA> subject`, or "No merged PRs." when the release has neither. A commit gets no Linear comment. The check then reports the tag and the URL of the release. A release that has its tag and URL gets no second GitHub release.
- **Latest.** Before the check makes a GitHub release, it reads the tag of the Latest release on GitHub. When that tag is `release-<M>` and M is higher than N, the check adds `--latest=false`. Thus an older release that publishes late does not become Latest on GitHub. The check reads GitHub, not the API: a GitHub release with no report in the API also counts.
- **A tag that exists.** When the tag `release-<N>` is on the SHA of the release, the check reads its release, or makes one when the tag has none, and goes on. When the tag is on another SHA, the check reports an error and writes no comment. A person removes the cause.
- **The comments.** Each distinct issue of the PRs that is not in `commentedIssues` gets one comment: "Live in release-<N> (`<short sha>`): <githubUrl>. PRs: #N, …". A PR with no issue gets no comment. When the issue has a comment that starts with `Live in release-<N> (`, the check writes no second comment. The match uses the whole tag: `release-1` does not match `release-12`. After each comment, the check reports the key.
- **An error.** When `gh` fails, the check reports the error and writes no comment. When a comment fails, the check goes on to the other issues, and then reports the error. An error on one release does not stop the pass. The next pass tries again. `.data/runner.log` has each error line of a release once. A failed read of the releases logs on each pass.
- **The end.** When each step succeeds, the check reports `done: true`, and the API sets `publishedAt`.
- **A release with no number or no SHA.** The check makes no tag, also no tag `release-null`: it skips the release and sets `publishError` once.
- **The stop.** When the runner stops, or when it has no held renew of the runner lease, the check stops between two steps. The next pass goes on from the steps that the API has.

The token of the runner needs write access to Contents for the GitHub release. A runner with no `GH_TOKEN` makes the GitHub release with the token that `gh` finds next: `GITHUB_TOKEN`, or the stored login of `gh`. With no token, the release keeps `publishError` and gets no comment.

## Dev runs after scoping

With `dev_after_scoping: auto`, a publish that ends a scoping run done queues a dev run for each published issue ([ADR 0020](adrs/0020-the-publish-queues-the-dev-runs.md)). A published issue is an issue of a doc of the draft that is not a cancel. The runner first waits for a sync, because the API starts a dev run only on an issue that its copy has in Todo or In Progress. When the sync fails or the runner stops during the sync, the runner queues no dev run and logs one line: start the dev runs by hand. A crash of the runner after the ack of the publish also loses the queue, with no log line. The runner then reads the status of each issue from Linear, and queues a dev run only for an issue in Todo.

- A single issue gets the dev run in the watch of the scoping run.
- An epic with published children gets a dev run for each child, in the order of blocked-by in the draft and in Linear: a blocker comes first. The root gets none. A child with an open watch gets the dev run in that watch. Else the runner starts a new watch on the child.

A queue that fails, for example with 409 for an issue that has an active run, logs one line. The publish stays done.

The publish queues the dev runs once. A click on a published draft gets 409. When the API completed the draft but the runner did not get the response, the runner reads the draft. It then syncs and queues the dev runs, as after a publish with no error.

With either setting, a queued dev run is held while an open blocker in its team has an active dev run and no branch on origin. Thus the children of an epic that are queued together wait for their blockers. When the branch comes on origin, the check of the queue frees the run, and the claim stacks it on that branch. When the dev run of the blocker ends with no branch, the run is freed and starts off `origin/main`.

A blocker in another team does not hold or stack a dev run: its code is in another repo, and the runner does no work over two repos (WT-424).

## The settings of the team

The store holds the runner settings of each team, with versions ([ADR 0036](adrs/0036-the-store-holds-the-runner-settings-of-each-team.md)). A person changes them on the settings page of the web app. A run cannot change them. No file of the checkout gives settings.

The runner reads the settings of its team (`GET /teams/:team/settings`) when it starts, and again on each change of the topic `team_settings_versions` and on each `ready` of the stream of changes ([events.md](events.md)). A change needs no commit and no restart: the next merge check, merge queue, handoff queue, publish or check run uses the new value.

- **The start.** The start log has one line for each setting: `<key>: <value> (<source>)`. The source is `store vN`, `default: no settings version` when the team has no version (the 404 `settings of the team not found`), or `flag --max-runs`. When the read fails with another error, also with another 404, the runner does not start: `make runner` shows the error, and the runner exits 1.
- **A change.** The runner logs one line for each changed setting with the new version, for example `settings: auto_merge: rules (store v3)`.
- **A failed read after the start.** The runner keeps the last values and logs the error. The next change or `ready` reads again. The api does not delete a version: after the runner read a version, a 404 of no settings version is a failed read.

| Key | Values | Default |
|---|---|---|
| `merge_main` | when the runner queues merge runs: `never`, `conflicts` (only when the merge has conflicts) or `always` | `conflicts` |
| `handoff_after_dev` | `auto`, or `manual`: the user starts the handoff run from the watch page | `auto` |
| `dev_after_scoping` | `auto`: the publish of a scoping run queues the dev runs ([ADR 0020](adrs/0020-the-publish-queues-the-dev-runs.md)), or `manual`: the user starts each dev run | `manual` |
| `auto_merge` | `never`, or `rules`: the runner merges a PR when the merge rule gives `merge` ([ADR 0021](adrs/0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md)). With either value, the merge check stores the verdict on the watch. | `never` |
| `max_runs` | the most agent turns of the runner at a time, besides the forced slot: the claimed runs and the resume turns. A whole number of 1 or more. The `--max-runs` flag of `serve` goes over it: see [The limit of the turns](#the-limit-of-the-turns). | `5` |
| `release_test_pr` | the number of the test PR of the release checks in `WATCHTOWER_REPO` ([ADR 0027](adrs/0027-a-check-run-writes-to-one-test-pr-through-the-runner.md)). A check run then gets the test tools, which write only to this PR and its watch, and the merge check holds the PR. None: a check run only reads. | none |
| `merge_hold_paths` | the globs of the paths that hold a PR from a merge by the runner. A glob is a path from the root of `WATCHTOWER_REPO`, with `**`, `*` and `?` only. The defaults are paths of the watchtower repo: for another `WATCHTOWER_REPO`, set `merge_hold_paths`. | the `mergeHoldPaths` of `DEFAULT_TEAM_SETTINGS` in `packages/contract/src/settings.ts` ([ADR 0036](adrs/0036-the-store-holds-the-runner-settings-of-each-team.md)) |
| `full_review_paths` | the globs of the paths that give a handoff run `full` review, whatever Jev answers ([ADR 0031](adrs/0031-the-runner-picks-the-shape-of-a-handoff-run.md), rule 4): the files that change what a run can do. The globs are as in `merge_hold_paths`. Each pick reads them, and the shape records the paths of the branch that matched. Empty: rule 4 never applies. The defaults are paths of the watchtower repo. | the `fullReviewPaths` of `DEFAULT_TEAM_SETTINGS` in `packages/contract/src/settings.ts` |
| `output_proof_threshold` | from 0 to 1. A handoff run gets `output` proof when the `pOutput` of Jev is at or above it ([ADR 0031](adrs/0031-the-runner-picks-the-shape-of-a-handoff-run.md), rule 3). With `output` proof, a branch of at most `skim_max_lines` changed lines gets `skim` review (the size rule). Each pick reads it, and the shape records it. | `0.8` |
| `light_review_threshold` | from 0 to 1. A handoff run gets `light` review when the `pLight` of Jev is at or above it and the PR touches no full review path, unless the size rule gives `skim` review ([ADR 0031](adrs/0031-the-runner-picks-the-shape-of-a-handoff-run.md), rules 3 and 4). Each pick reads it, and the shape records it. | `0.8` |
| `skim_max_lines` | a whole number of 0 or more: the limit of the size rule ([ADR 0031](adrs/0031-the-runner-picks-the-shape-of-a-handoff-run.md), rule 3). A handoff run with `output` proof gets `skim` review when each file of its branch has line counts and the added and removed lines are at most it, and the PR touches no full review path. Each pick reads it, and the shape records it. | `50` |

With no settings version, each key has its default.

## The activity log

The runner records each tool call of a run, each end of a turn, and the start and end of each subagent. The Activity tab of the watch shows them. A record keeps the tool, a short summary of the input, the result and the duration. The summary of a command is its first line. A URL loses its credentials and its query. The runner masks the secrets in the summary.

When the push gate denies a tool call, the record keeps the call with the result Denied. A record also keeps a hash of the input and a hash of the output. It never keeps the contents of a file or the output of a tool. The API shows a record for 30 days, and deletes it when the next record comes in after that. To change the limit, set `WATCHTOWER_ACTIVITY_RETENTION_DAYS` in `.env`, to a number of days up to 36500.

When the API does not answer the post of a record or of a chat message, the runner tries the post again after 1 s and after 2 s. Each try stops after 5 s. After the 3rd try, the runner logs the error and drops the post. An answer with an error drops the post at once. A post that the API wrote but did not answer can show twice.

The runner also posts the usage of each query: a turn, each search of the turn, and each ops turn. It posts the `modelUsage` of the result message to `POST /runs/:id/usage`, with a new key and the `session_id` of the result. A query with no result message posts no usage. The body leaves out a model with 0 in each token count and in the cost. For the API, such a model is a reset of the session, so the next body counts the whole session again. The usage post is in the queue of the activity log. Each try of the post sends the same key, and the flush before the status of the run waits for the post.

## Questions

Agents post questions through the `watchtower` tools, not the API ([ADR 0004](adrs/0004-watch-tower-owns-the-agent-message-store-and-api.md)). Each question belongs to a run. The user answers it in the inbox or on the page of its watch.

The run stays running until the turn of the question ends. Then the runner sets the run waiting. An answer that comes before then gets 409 on its change to running. The API refuses with 409 a change to waiting of a run that is not running. Thus a late end of a turn does not make an ended or interrupted run active again. A waiting run stays waiting, and a retry of the change gets 200.

When the change to waiting fails, the run stays running with no heartbeat, and the heartbeat check interrupts it. The restart turn then also gets the pending answers of the run, unless the run has another open question. When the supervisor resumes an interrupted ops run with an open question, it sets the run waiting with no turn, and the answer resumes it.

## The stream

The runner reads `GET /events` to claim runs and resume wakeups at once: see [events.md](events.md).
