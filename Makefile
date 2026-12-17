# Watch Tower stack: the API, the web app, the database and the browser in compose, the runner
# detached in the devcontainer.
# make up, make down, make logs, make status, make runner, make supervisor, make worktree,
# make install, make runner-package, make prune, make host-check, make skills, make bundle-export,
# make bundle-import.
# make rebuild and make shell run on the host: they drive the devcontainer of this checkout.

# -p gives the project name of .env precedence over COMPOSE_PROJECT_NAME in the shell:
# without it, a worktree takes over the containers of the primary checkout.
# The test points ENV_FILE at a temp file.
ENV_FILE ?= .env
# $(call env_of,<file>,<key>) is the value of the key in the file, empty when the file or the key
# is missing. As with compose: the last line of a key wins, a line can start with spaces and export,
# = or : with spaces around it is between the key and the value, and spaces and a CR at the end are
# not part of the value. A quoted value ends at its closing quote: the rest of the line is not part of
# it, and a # in the quotes stays. In a value without quotes, a comment starts at a space and #.
# Escapes and ${OTHER} are not parsed. The echo gives the input of sed a final newline: without it,
# an empty last KEY= with no final newline gives no line, and tail -n 1 takes the line before it.
# scripts/worktree (env_of) and packages/runner/src/dotenv.ts (envValue) are copies: keep the three
# the same. test/make.sh and packages/runner/test/dotenv.test.ts have the cases.
env_of = $(shell { cat '$(1)'; echo; } 2>/dev/null | sed -n -E 's/^[[:space:]]*(export[[:space:]]+)?$(2)[[:space:]]*[=:][[:space:]]*//p' | tail -n 1 | \
	sed -E "s/[[:space:]]+$$//; /^[\"']/!s/ \#.*//; s/[[:space:]]+$$//; s/^\"([^\"]*)\".*|^'([^']*)'.*/\1\2/")
env = $(call env_of,$(ENV_FILE),$(1))
# make host-check reads the host service URLs from this file when the shell has none.
# The test points HOST_ENV_FILE at a temp file.
HOST_ENV_FILE ?= .devcontainer/.env
# Seconds that make host-check waits for each host service.
HOST_TIMEOUT ?= 3
PROJECT := $(call env,COMPOSE_PROJECT_NAME)
# The default provenance attestation gives each build a new image id, and a new image recreates
# the containers. Without it, compose up is a no-op for unchanged images.
# The test points DOCKER at a stub.
DOCKER ?= docker
# The pack of the runner package (ADR 0033). The test points it at a stub.
RUNNER_PACKAGE ?= scripts/runner-package
# The prune of make up keeps a network younger than this, in seconds.
NET_GRACE ?= 300
# make prune keeps containers that stopped less than this ago, and build cache younger than this.
# A whole number of h, m or s.
PRUNE_AGE ?= 72h
COMPOSE := BUILDX_NO_DEFAULT_ATTESTATIONS=1 $(DOCKER) compose $(if $(PROJECT),-p $(PROJECT))
SERVICES := watchtower-db watchtower-api watchtower-web watchtower-browser
# MAX_RUNS=N passes --max-runs N. Without it, max_runs of the settings of the team (settings page) decides.
RUNNER ?= pnpm --filter @watchtower/runner start serve$(if $(MAX_RUNS), --max-runs $(MAX_RUNS))
# The Linear team of the runner and the supervisor (ADR 0033): they work only for it. They have no default
# themselves, and exit without it. make runner, make supervisor and make up give them WT when the shell and the
# command line have none.
WATCHTOWER_TEAM ?= WT
# The test points DATA at a temp dir.
DATA ?= .data
# The data dir of watchtower-db. compose.yaml mounts .data/pg.
PG := $(DATA)/pg
PID := $(DATA)/runner.pid
LOG := $(DATA)/runner.log
# The supervisor runs the ops runs (ADR 0017), in the loop of scripts/supervisor-loop. tsx runs it in the runner
# package, so the loop gets its exit code: pnpm --filter can change an exit code to 1. The test points SUPERVISOR
# at a stub.
SUPERVISOR ?= env -C $(CURDIR)/packages/runner node_modules/.bin/tsx src/cli.ts supervise
SUPERVISOR_PID := $(DATA)/supervisor.pid
SUPERVISOR_LOG := $(DATA)/supervisor.log
# The handover from a supervisor outside the loop to the loop: its pid file, and its wait for the end of the ops
# run of the old supervisor. The test points WAIT_OPS_IDLE at a stub.
SUPERVISOR_HANDOVER_PID := $(DATA)/supervisor-handover.pid
WAIT_OPS_IDLE ?= env -C $(CURDIR)/packages/runner node_modules/.bin/tsx src/cli.ts wait-ops-idle
# The drain before the stop of the runner (WT-818): make runner and make up run it when a runner of the checkout runs.
# It waits until no non-ops run of the team is running, at most DRAIN_MS of the contract (20 min). DRAIN=0 skips it.
# The make commands of the supervisor have DRAIN=0 (opsEnv of packages/runner/src/ops-steps.ts). The test points
# DRAIN_RUNNER at a stub.
DRAIN_RUNNER ?= env -C $(CURDIR)/packages/runner node_modules/.bin/tsx src/cli.ts drain
# The loop is a file of the repo of this Makefile, also when make runs with -C in another dir.
SUPERVISOR_LOOP_SCRIPT := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))/scripts/supervisor-loop
# The $$0 of the shell of the handover: supervisor_handover finds the handover by it in /proc/<pid>/cmdline.
HANDOVER_MARK := watchtower-supervisor-handover
# Seconds that make supervisor waits after SIGTERM, then SIGKILL. The supervisor waits for its ops command. Before its
# restart step, op_execute of a release can run the fetch of the check (60 s) and the steps of the pull with local
# commits (STEP_TIMEOUTS of packages/runner/src/ops-steps.ts: fetch 60 s, merge 60 s, push 120 s, install 600 s), then
# the drain (DRAIN_MS of the contract, 1200 s). The restart step (make up, make runner or watchtower runner) has no
# timeout: 300 s is only an allowance for it, and the sum is 2400 s. A restart step that runs longer can still be
# killed. The test makefile-timeouts.test.ts of the runner package keeps this value at that sum or more.
SUPERVISOR_STOP_TIMEOUT ?= 2400
# Seconds that the start of the supervisor and the start of its handover wait for their pid file. The wait ends when the
# file is there, or when the handover ended: the handover removes its pid file when it ends.
SUPERVISOR_START_TIMEOUT ?= 10
# Seconds that the start of the runner waits for its pid file. The wait ends when the file is there.
RUNNER_START_TIMEOUT ?= 10
# Seconds that the stop of the runner waits after SIGTERM, then SIGKILL.
STOP_TIMEOUT ?= 10
# Seconds that the stop waits for /runs?status=running.
LIST_TIMEOUT ?= 5
# The cwd of a runner process of this checkout: pnpm runs cli.ts in the runner package. A runner of a
# worktree has its cwd under .worktrees/, so the stop of this checkout leaves it alive.
# The test points RUNNER_CWD at a temp dir, so that it does not stop the runner of the checkout.
RUNNER_CWD ?= $(CURDIR)/packages/runner
# The proc filesystem that runner_pids and supervisor_pids read, and the environ of each supervisor that
# handover_supervisor reads. The cmdline of a pid file is read from /proc. The test points PROC at a fake dir.
PROC ?= /proc
# The seed of the WT bundle (ADR 0034). make up runs it after compose up. It waits for the api, and writes no
# version when the store has the bundle. With no export file, it writes the starter bundle (bundles/starter/) as
# version 1, and reads no git commit. The starter bundle holds only the skills of the runs. After the seed, a person
# edits the bundle in /bundles/wt: a change to bundles/starter/ reaches a bundle with a version only with
# make bundle-import. The test points SEED at a stub.
SEED ?= pnpm --filter @watchtower/api bundle:seed
# make skills and make bundle-export read the bundle of WT from the api (ADR 0034). tsx runs the command with no pnpm,
# so that a failure prints only its reason. The test points BUNDLE_ROOT at a temp checkout.
BUNDLE_EXPORT ?= packages/api/node_modules/.bin/tsx packages/api/src/bundle-export.ts
BUNDLE_ROOT ?= $(CURDIR)
# The export file of make bundle-export, from the top of the checkout. Empty: .bundles/wt.json, and bundle:seed reads it
# when it exists, else it reads the starter bundle. Set: bundle:seed reads that file, and fails when it does not exist.
BUNDLE_SEED_FILE ?=
# make bundle-import writes the files of BUNDLE_DIR as a new version of bundle BUNDLE, through the api (ADR 0034,
# Edit). BUNDLE_DIR is from the top of the checkout. Empty: the starter bundle, bundles/starter. FORCE=1 lets it
# write when the bundle has a version with other files. Each other value of FORCE, and no FORCE, does not. The test
# points BUNDLE_IMPORT at env.
BUNDLE_IMPORT ?= packages/api/node_modules/.bin/tsx packages/api/src/bundle-import.ts
BUNDLE ?= wt
BUNDLE_DIR ?=
FORCE ?=
# The recipes give these to the command in its env, not with export: the env of the runner does not get them.
BUNDLE_ENV = BUNDLE_ROOT='$(BUNDLE_ROOT)' BUNDLE_SEED_FILE='$(BUNDLE_SEED_FILE)'
# The devcontainer CLI. Set DEVCONTAINER=devcontainer to use an installed binary in place of npx.
DEVCONTAINER ?= npx --yes @devcontainers/cli@0.89.0

# A checkout is a worktree when its .git file points into a worktrees/ dir, or its git dir is not
# the common git dir. The .git file check also finds a worktree with a broken .git link. A submodule
# has a .git file too, but it points into modules/. Set WORKTREE=1 or WORKTREE= to override.
WORKTREE := $(shell { grep -qs '^gitdir: .*/worktrees/[^/]*$$' .git || \
	[ "$$(git rev-parse --path-format=absolute --git-dir 2>/dev/null)" != \
	"$$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" ]; } && echo 1)
# make up in a worktree starts no runner unless WORKTREE_RUNNER=1: the agent of a run does make up
# in its worktree. The runner sets WATCHTOWER_RUN in the env of each run. With it, make up starts no
# runner, make up and make down do not stop the runner, and make runner fails. This also applies in
# the primary checkout, where a chat shares .data/runner.pid with the live runner. See
# docs/worktrees.md.
UP_RUNNER := $(if $(WATCHTOWER_RUN),,$(if $(WORKTREE),$(filter 1,$(WORKTREE_RUNNER)),1))

# The runner reads the API URL and the token from its env. The port of .env wins over the shell,
# and the command line wins over .env. The token of the shell wins, as it does for compose. In a
# worktree, the API URL of the worktree wins over the shell, and no runner starts when the port of
# the runner URL is empty or is the port of the primary api: a runner of a worktree never claims
# work from the primary api. See docs/worktrees.md.
ENV_PORT := $(call env,WATCHTOWER_API_PORT)
WATCHTOWER_API_PORT := $(or $(ENV_PORT),8100)
# The port of the primary api is WATCHTOWER_API_PORT of the .env next to the common git dir, else
# 8100. With no common git dir (a broken .git link), PRIMARY_ENV_FILE is empty, so it is not the
# .env of the worktree. The test points PRIMARY_ENV_FILE at a temp file.
GIT_COMMON := $(shell git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)
PRIMARY_ENV_FILE ?= $(if $(GIT_COMMON),$(dir $(GIT_COMMON)).env)
SET_PORT := $(if $(filter command line,$(origin WATCHTOWER_API_PORT)),$(WATCHTOWER_API_PORT),$(ENV_PORT))
WATCHTOWER_TOKEN ?= $(call env,WATCHTOWER_TOKEN)
ifneq ($(WORKTREE),)
WATCHTOWER_API_URL := http://localhost:$(WATCHTOWER_API_PORT)
else
WATCHTOWER_API_URL ?= http://localhost:$(WATCHTOWER_API_PORT)
endif
export WATCHTOWER_API_URL WATCHTOWER_TOKEN
# The port of http://user:password@host:port/path, empty when the URL has none. The userinfo is
# before the last @. The port is after the last : of the host part, also for an IPv6 host
# ([::1]:8100). A port that is not all digits is empty.
URL_HOST := $(lastword $(subst @, ,$(word 2,$(subst /, ,$(WATCHTOWER_API_URL)))))
# $(call digits,x) is x when x is all digits, else empty.
digits = $(if $(strip $(subst 0,,$(subst 1,,$(subst 2,,$(subst 3,,$(subst 4,,$(subst 5,,$(subst 6,,$(subst 7,,$(subst 8,,$(subst 9,,$(1)))))))))))),,$(1))
URL_PORT := $(if $(findstring :,$(URL_HOST)),$(call digits,$(lastword $(subst :, ,$(URL_HOST)))))
# A primary port that is not all digits is not a port: then the primary port is 8100.
# $(call nozeros,x) removes the leading zeros of each word of x: 08100 and 8100 are the same port.
# A word of zeros only becomes 0.
nozero = $(if $(filter 0%,$(1)),$(if $(filter 0,$(1)),0,$(call nozero,$(patsubst 0%,%,$(1)))),$(1))
nozeros = $(foreach w,$(1),$(call nozero,$(w)))
ifneq ($(WORKTREE),)
PRIMARY_PORT := $(call nozeros,$(or $(foreach w,$(call env_of,$(PRIMARY_ENV_FILE),WATCHTOWER_API_PORT),$(call digits,$(w))),8100))
NO_RUNNER_PORT := $(if $(and $(SET_PORT),$(URL_PORT)),,1)
PRIMARY_RUNNER_PORT := $(if $(NO_RUNNER_PORT),,$(filter $(PRIMARY_PORT),$(call nozeros,$(URL_PORT))))
endif

# watchtower-db runs as the user of make, so the files of .data/pg belong to that user and not to
# uid 70 of the image. Then a removal of the checkout needs no sudo. The shell sets UID, but not
# as an env value, so compose gets its own names.
WATCHTOWER_UID := $(shell id -u)
WATCHTOWER_GID := $(shell id -g)
export WATCHTOWER_UID WATCHTOWER_GID

.PHONY: up down runner supervisor logs status worktree install runner-package prune host-check skills bundle-export bundle-import rebuild shell test

## Start or restart the stack: stop the runner, prune the watchtower-* networks, make .data/pg,
## compose up (db, api, web, browser), seed the WT bundle when the store has none, then start the runner,
## and the supervisor when it does not run.
## The old runner stops first, so that it does not claim a run from a new api that it cannot read. Before the stop,
## the drain waits for the running runs (drain_runner). DRAIN=0 skips it.
## With WATCHTOWER_RUN, the runner does not stop or start. In a worktree, no runner starts unless
## WORKTREE_RUNNER=1. The supervisor starts under the same conditions as the runner, and make up never
## stops it: the supervisor runs make up for the up action (ADR 0017). A supervisor outside the loop gets a
## handover (handover_supervisor). See docs/stack.md for the network prune, --renew-anon-volumes and the mkdir.
up:
ifneq ($(WATCHTOWER_RUN),)
	@echo "runner: not stopped, WATCHTOWER_RUN is set: a run of the runner made this call."
else
	@$(drain_runner)
	@$(stop_runner)
endif
	@$(prune_networks)
	@mkdir -p $(PG)
	$(COMPOSE) up -d --build --renew-anon-volumes $(SERVICES)
	@$(BUNDLE_ENV) $(SEED)
ifeq ($(UP_RUNNER),1)
	@$(RUNNER_PACKAGE) || echo "runner-package: warning, the pack failed: a project devcontainer cannot install the package of this contract."
	@$(start_runner)
	@$(handover_supervisor)
	@$(start_supervisor_once)
else ifneq ($(WATCHTOWER_RUN),)
	@echo "runner: not started, WATCHTOWER_RUN is set: a run of the runner made this call."
else
	@echo "runner: not started, this checkout is a worktree. Use make up WORKTREE_RUNNER=1 or make runner to start one."
endif

## Without WATCHTOWER_RUN, stop the runner. Then remove the containers, their anonymous
## node_modules volumes and the <project>_default network of the stack. The bind mounts (.data/,
## with the database in .data/pg) stay. On a stack that is not up, compose down does nothing.
## With WATCHTOWER_RUN, the runner does not stop: a run of the runner never stops the runner (see
## UP_RUNNER).
down:
ifneq ($(WATCHTOWER_RUN),)
	@echo "runner: not stopped, WATCHTOWER_RUN is set: a run of the runner made this call."
else
	@$(stop_runner)
endif
	$(COMPOSE) down -v

## Restart the runner only. In a worktree too, against the api of the worktree. Before the stop, the drain waits for
## the running runs (drain_runner). DRAIN=0 skips it. A supervisor outside the loop gets a handover
## (handover_supervisor). With WATCHTOWER_RUN, it fails and does not stop or start a runner.
runner:
	@$(refuse_run)
	@$(drain_runner)
	@$(stop_runner)
	@$(start_runner)
	@$(handover_supervisor)

## Restart the supervisor only: the process that runs the ops runs (ADR 0017), in its loop. Only this target
## and the handover stop the supervisor. make up, make down and make runner leave it alive: the supervisor runs make
## up and make runner for the ops actions. With WATCHTOWER_RUN, it fails and does not stop or start
## a supervisor. The stop ends the loop, and interrupts the ops run in a turn. The new supervisor resumes it.
supervisor:
	@if [ -n "$(WATCHTOWER_RUN)" ]; then \
		echo "supervisor: not started, WATCHTOWER_RUN is set: a run of the runner never starts a supervisor." >&2; \
		exit 1; \
	fi
	@$(stop_supervisor)
	@$(start_supervisor)

## Follow the runner log.
logs:
	@mkdir -p $(DATA) && touch $(LOG)
	tail -f $(LOG)

## The compose services with their health, the pid of the runner pid file when that process is the
## runner, and each runner process of the checkout with its session. "runner: not running" when there is
## none. The same for the supervisor.
status:
	@$(COMPOSE) ps $(SERVICES)
	@pid=$$($(runner_pid_file)); pids=$$($(runner_pids)); \
	if [ -n "$$pid" ]; then echo "runner: $$pid (pid file)"; \
	elif [ -z "$$pids" ]; then echo "runner: not running"; fi; \
	for p in $$pids; do \
		echo "runner process: $$p, session $$(ps -o sid= -p "$$p" | tr -d ' '): $$(tr '\0' ' ' <"/proc/$$p/cmdline" 2>/dev/null)"; \
	done
	@pid=$$($(supervisor_pid_file)); pids=$$($(supervisor_pids)); \
	if [ -n "$$pid" ]; then echo "supervisor: $$pid (pid file)"; \
	elif [ -z "$$pids" ]; then echo "supervisor: not running"; fi; \
	for p in $$pids; do \
		echo "supervisor process: $$p, session $$(ps -o sid= -p "$$p" | tr -d ' '): $$(tr '\0' ' ' <"/proc/$$p/cmdline" 2>/dev/null)"; \
	done

## Create .worktrees/$(NAME) on its branch, with the env files, its own compose project and ports.
## NAME=<name> [BRANCH=<branch>] [BASE=<ref>]
## make gives the script NAME, BRANCH and BASE in its env, from the command line or the env.
## The values do not go into the shell text, so a quote or a backtick in them does no harm.
worktree:
	scripts/worktree

## pnpm install --frozen-lockfile in this checkout, under the install lock of the pnpm store. Each
## filesystem has its own store and lock. See scripts/install-deps. Then pack the runner package of the contract of
## this checkout (make runner-package): a pull or a release of WT, with its make install, publishes it. A failed pack
## only warns, as in make up: install is the last step of a pull and a release.
install:
	scripts/install-deps
	@$(RUNNER_PACKAGE) || echo "runner-package: warning, the pack failed: a project devcontainer cannot install the package of this contract."

## Run the tests of the checkout: pnpm test, with the state of make removed from the env.
## pnpm test runs test/make.sh, which calls make again: without UNSET_ENV, the inner calls get the MAKEFLAGS,
## WORKTREE and command-line variables of this make. The WATCHTOWER_ names stay, and so do the caps of pnpm test,
## VITEST_MAX_WORKERS and SHELL_TEST_JOBS: make test VITEST_MAX_WORKERS=6 sets 6 workers. The Makefile does not
## read the caps, so the inner calls do not change with them.
test:
	env $(call unset_env,VITEST_MAX_WORKERS SHELL_TEST_JOBS) pnpm test

## Pack the runner package of the contract of this checkout into .data/runner-package/<contract>.<digest>.tgz (ADR
## 0033, Runner package). GET /runner-package of the api serves it to watchtower install of a project devcontainer.
## See scripts/runner-package and docs/runner-package.md.
runner-package:
	@$(RUNNER_PACKAGE)

## Free the space of the docker-in-docker: remove the containers that stopped more than PRUNE_AGE
## ago (default 72h), the build cache older than PRUNE_AGE, and the anonymous volumes that no
## container uses. [PRUNE_AGE=<N>h|<N>m|<N>s]
## The recipe is packages/runner/bin/prune: a person runs it here, and the runner runs the script on a
## low docker disk. With WATCHTOWER_RUN, it fails: an agent must not remove the data of other stacks.
## See docs/stack.md.
prune:
	@WATCHTOWER_RUN='$(WATCHTOWER_RUN)' PRUNE_AGE='$(PRUNE_AGE)' DOCKER='$(DOCKER)' packages/runner/bin/prune

## Ask each host model service that is set for an answer: reachable, unreachable or not set.
## Any HTTP answer is reachable. It always exits 0: a host service is optional.
## The URL of the shell wins: clients in the devcontainer see that one. When the shell has none,
## the URL of .devcontainer/.env is used.
## The URLs go to the recipe in its env, not in the shell text.
host-check: export WHISPER_URL := $(or $(WHISPER_URL),$(call env_of,$(HOST_ENV_FILE),WHISPER_URL))
host-check: export LLM_URL := $(or $(LLM_URL),$(call env_of,$(HOST_ENV_FILE),LLM_URL))
host-check:
	@for name in WHISPER_URL LLM_URL; do \
		eval "url=\$$$$name"; \
		if [ -z "$$url" ]; then echo "$$name: not set"; \
		elif curl -s -o /dev/null --max-time $(HOST_TIMEOUT) "$$url"; then echo "$$name: reachable, $$url"; \
		else echo "$$name: unreachable, $$url"; fi; \
	done

## Write the current version of the bundle of WT into this checkout (ADR 0034): each file at its path, with mode
## 0755 when it is executable, and a link .claude/skills/<name> to ../../docs/skills/<name> for each skill. A path
## that git tracks, for example scripts/prose-lint, is skipped. The files and links of the last make skills that the
## version does not have are removed. With no api or no bundle, it fails and changes no file. A change to a skill
## goes through the web app, not through these files.
skills:
	@$(BUNDLE_ENV) $(BUNDLE_EXPORT) skills

## Write the current version of the bundle of WT to BUNDLE_SEED_FILE (default .bundles/wt.json). bundle:seed of a
## new stack reads it.
bundle-export:
	@$(BUNDLE_ENV) $(BUNDLE_EXPORT) export

## Write the files of BUNDLE_DIR (default bundles/starter), plus scripts/prose-lint and scripts/prose-lint.d/ of this
## checkout, as a new version of bundle BUNDLE (default wt) through the api. Only a person runs it: no run, merge or
## make up does. With files equal to the files of the current version, it writes no version. When the bundle has a
## version with other files, it writes only with FORCE=1: without it, it prints the changes and fails. The new
## version replaces the version in use, and the old version stays in the store. It creates no bundle. After it, the
## store is still the source of the runs.
bundle-import:
	@$(BUNDLE_ENV) BUNDLE='$(BUNDLE)' BUNDLE_DIR='$(BUNDLE_DIR)' FORCE='$(FORCE)' $(BUNDLE_IMPORT)

## On the host: remove the devcontainer of this checkout and build it again from .devcontainer/.
rebuild:
	$(DEVCONTAINER) up --workspace-folder . --remove-existing-container

## On the host: open a bash shell in the devcontainer of this checkout. Starts it when it is down.
shell:
	@$(DEVCONTAINER) up --workspace-folder . >/dev/null
	$(DEVCONTAINER) exec --workspace-folder . bash

define refuse_run
if [ -n "$(WATCHTOWER_RUN)" ]; then \
	echo "runner: not started, WATCHTOWER_RUN is set: a run of the runner never starts a runner." >&2; \
	exit 1; \
fi
endef

# env -u removes these names from the env of the runner and the supervisor: the state of make
# (MAKE_STATE), and each variable of the make command line. Without it, the agent of a run gets them, and
# its make up starts a runner or stops the runner of this checkout. The WATCHTOWER_ names stay: the runner
# reads its config from them. Another variable of the shell env stays, unless the make command line sets it too.
# sessionEnv of the runner also removes MAKE_STATE from the env of the agent.
MAKE_STATE := MAKEFLAGS MFLAGS MAKELEVEL MAKEOVERRIDES MAKE_TERMOUT MAKE_TERMERR WORKTREE WORKTREE_RUNNER DATA ENV_FILE \
	PRIMARY_ENV_FILE
# $(call strip_chars,x,chars) is x without each of the chars.
strip_chars = $(if $(2),$(call strip_chars,$(subst $(firstword $(2)),,$(1)),$(wordlist 2,$(words $(2)),$(2))),$(1))
NAME_CHARS := _ a b c d e f g h i j k l m n o p q r s t u v w x y z A B C D E F G H I J K L M N O P Q R S T U V W X Y Z \
	0 1 2 3 4 5 6 7 8 9
# $(call shell_name,x) is x when x is a name of the shell, [A-Za-z_][A-Za-z0-9_]*, else empty. Make exports
# only a command-line variable with a name of the shell. Another name, such as X&true, can run a command in
# the recipe, so UNSET_ENV does not include it.
shell_name = $(if $(call strip_chars,$(1),$(NAME_CHARS)),,$(if $(filter 0% 1% 2% 3% 4% 5% 6% 7% 8% 9%,$(1)),,$(1)))
COMMAND_LINE_NAMES = $(foreach v,$(.VARIABLES),$(if $(filter command line,$(origin $(v))),$(call shell_name,$(v))))
# $(call unset_env,names) is UNSET_ENV without the command-line variables of names.
unset_env = $(addprefix -u ,$(sort $(MAKE_STATE) $(filter-out WATCHTOWER_% $(1),$(COMMAND_LINE_NAMES))))
UNSET_ENV = $(call unset_env)

# setsid makes the runner the leader of a new session, so a closed terminal does not stop it.
# The session leader writes its own pid: setsid forks when it is already a process group leader.
define start_runner
if [ -n "$(NO_RUNNER_PORT)" ]; then \
	echo "runner: not started, $(ENV_FILE) has no WATCHTOWER_API_PORT. A worktree runner needs the port of the worktree api." >&2; \
	exit 1; \
fi; \
if [ -n "$(PRIMARY_RUNNER_PORT)" ]; then \
	echo "runner: not started, port $(PRIMARY_RUNNER_PORT) is the port of the primary api ($(or $(PRIMARY_ENV_FILE),no primary .env: the default port 8100)). A worktree runner needs the port of the worktree api." >&2; \
	exit 1; \
fi; \
mkdir -p $(DATA); rm -f $(PID); \
env $(UNSET_ENV) WATCHTOWER_TEAM='$(WATCHTOWER_TEAM)' \
	setsid sh -c 'echo $$$$ > $(PID); exec nohup $(RUNNER)' </dev/null >>$(LOG) 2>&1 & \
for i in $$(seq $$(($(RUNNER_START_TIMEOUT) * 10))); do [ -s $(PID) ] && break; sleep 0.1; done; \
if [ -s $(PID) ]; then echo "runner: $$(cat $(PID)), log in $(LOG)"; \
else echo "runner: no pid file after $(RUNNER_START_TIMEOUT) s, log in $(LOG)"; fi
endef

# The supervisor starts as the runner does: detached in a session of its own, without the names of UNSET_ENV, and only
# against the api of this checkout. The session leader is scripts/supervisor-loop, and the pid file has its pid. A command
# of an ops action runs in that session. A runner that make up or make runner starts there leads its own session, so a
# stop of the supervisor leaves it alive. In a worktree, the supervisor gets WORKTREE_RUNNER=1: its make up then starts a runner.
define start_supervisor
if [ -n "$(NO_RUNNER_PORT)" ]; then \
	echo "supervisor: not started, $(ENV_FILE) has no WATCHTOWER_API_PORT. A worktree supervisor needs the port of the worktree api." >&2; \
	exit 1; \
fi; \
if [ -n "$(PRIMARY_RUNNER_PORT)" ]; then \
	echo "supervisor: not started, port $(PRIMARY_RUNNER_PORT) is the port of the primary api. A worktree supervisor needs the port of the worktree api." >&2; \
	exit 1; \
fi; \
mkdir -p $(DATA); rm -f $(SUPERVISOR_PID); \
env $(UNSET_ENV) WATCHTOWER_TEAM='$(WATCHTOWER_TEAM)' \
	$(if $(WORKTREE),WORKTREE_RUNNER=1) setsid sh -c 'echo $$$$ > $(SUPERVISOR_PID); exec sh $(SUPERVISOR_LOOP_SCRIPT) $(SUPERVISOR)' </dev/null >>$(SUPERVISOR_LOG) 2>&1 & \
for i in $$(seq $$(($(SUPERVISOR_START_TIMEOUT) * 10))); do [ -s $(SUPERVISOR_PID) ] && break; sleep 0.1; done; \
if [ -s $(SUPERVISOR_PID) ]; then echo "supervisor: $$(cat $(SUPERVISOR_PID)), log in $(SUPERVISOR_LOG)"; \
else echo "supervisor: no pid file after $(SUPERVISOR_START_TIMEOUT) s, log in $(SUPERVISOR_LOG)"; fi
endef

# make up starts the supervisor only when no supervisor of the checkout runs: the process of the pid file, or
# a supervisor process (supervisor_pids). The supervisor runs make up itself, and that make up must not start a
# second one.
define start_supervisor_once
pid=$$($(supervisor_pid_file)); \
if [ -n "$$pid" ]; then \
	echo "supervisor: $$pid runs, not restarted. Use make supervisor to restart it."; \
elif [ -n "$$($(supervisor_pids))" ]; then \
	echo "supervisor: runs outside the pid file, not restarted. Use make supervisor to restart it."; \
else $(start_supervisor); fi
endef

# The pids of the supervisor processes of this checkout: each process whose cwd is RUNNER_CWD and whose
# command line has "cli.ts supervise". runner_pids does not find them: they have no "cli.ts serve".
define supervisor_pids
for p in $(PROC)/[0-9]*; do \
	[ "$$(readlink "$$p/cwd" 2>/dev/null)" = "$(RUNNER_CWD)" ] || continue; \
	case "$$(tr '\0' ' ' <"$$p/cmdline" 2>/dev/null)" in *"cli.ts supervise"*) echo "$${p#$(PROC)/}" ;; esac; \
done
endef

# Stop the supervisor of the pid file and each supervisor process of the checkout. The pid file counts only
# when its session has a supervisor process. SIGTERM goes to that session leader and to the top supervisor
# process of each other tree. The supervisor waits for its ops command before it exits. After
# SUPERVISOR_STOP_TIMEOUT, SIGKILL goes to each process that is left.
define stop_supervisor
sid=$$($(supervisor_pid_file)); \
found=" $$($(supervisor_pids) | tr '\n' ' ') "; procs=""; tops=""; for p in $$found; do \
	[ -n "$$sid" ] && [ "$$(ps -o sid= -p "$$p" 2>/dev/null | tr -d ' ')" = "$$sid" ] && continue; \
	procs="$$procs $$p"; \
	case "$$found" in *" $$(ps -o ppid= -p "$$p" 2>/dev/null | tr -d ' ') "*) continue ;; esac; \
	tops="$$tops $$p"; \
done; \
if [ -n "$$sid$$procs" ]; then \
	echo "supervisor: stopping$${sid:+ $$sid}$$tops"; \
	echo "supervisor: waits up to $(SUPERVISOR_STOP_TIMEOUT) s for an ops command in progress"; \
	[ -z "$$sid" ] || kill -TERM "$$sid" 2>/dev/null; \
	for p in $$tops; do kill -TERM "$$p" 2>/dev/null; done; \
	left() { { [ -n "$$sid" ] && pgrep -s "$$sid" >/dev/null; } && return 0; for p in $$procs; do kill -0 "$$p" 2>/dev/null && return 0; done; return 1; }; \
	i=0; while left && [ $$i -lt $$(($(SUPERVISOR_STOP_TIMEOUT) * 10)) ]; do sleep 0.1; i=$$((i + 1)); done; \
	if left; then \
		echo "supervisor: no exit after $(SUPERVISOR_STOP_TIMEOUT) s, SIGKILL"; \
		[ -z "$$sid" ] || pkill -KILL -s "$$sid"; \
		for p in $$procs; do kill -KILL "$$p" 2>/dev/null; done; \
	fi; \
fi; \
rm -f $(SUPERVISOR_PID)
endef

# Remove each network whose name starts with watchtower, that no container uses, running or
# stopped, and that is NET_GRACE seconds old or older. A failure warns and the prune goes on:
# compose up runs after it in all cases. When Docker is not reachable, compose up fails after
# the warning, as it does without the prune.
define prune_networks
if ! nets=$$($(DOCKER) network ls --format '{{.Name}}' 2>/dev/null); then \
	echo "networks: not pruned, docker is not reachable" >&2; \
fi; \
for net in $$nets; do \
	case "$$net" in watchtower*) ;; *) continue ;; esac; \
	if ! ids=$$($(DOCKER) ps -aq --filter "network=$$net" 2>/dev/null); then \
		echo "networks: kept $$net, the container check failed" >&2; continue; \
	fi; \
	[ -z "$$ids" ] || continue; \
	if ! created=$$($(DOCKER) network inspect -f '{{.Created.Unix}}' "$$net" 2>/dev/null); then \
		echo "networks: kept $$net, the age check failed" >&2; continue; \
	fi; \
	case "$$created" in ''|*[!0-9]*) echo "networks: kept $$net, the age check failed" >&2; continue ;; esac; \
	[ $$(( $$(date +%s) - created )) -ge $(NET_GRACE) ] || continue; \
	if $(DOCKER) network rm "$$net" >/dev/null 2>&1; then echo "networks: removed $$net"; \
	else echo "networks: warning, could not remove $$net" >&2; fi; \
done; true
endef

# The pids of the runner processes of this checkout: each process whose cwd is RUNNER_CWD and whose
# command line has "cli.ts serve". It does not depend on the pid file: a runner that another shell
# started, or that started when the pid file held another pid, has no pid in it.
define runner_pids
for p in $(PROC)/[0-9]*; do \
	[ "$$(readlink "$$p/cwd" 2>/dev/null)" = "$(RUNNER_CWD)" ] || continue; \
	case "$$(tr '\0' ' ' 2>/dev/null <"$$p/cmdline")" in *"cli.ts serve"*) echo "$${p#$(PROC)/}" ;; esac; \
done
endef

# The pid of the runner pid file, when that process is alive and its start time (field 22 of
# /proc/<pid>/stat) is at or before the mtime of the file plus 1 s. Else nothing: after an exit, the
# system can give the pid to a new process (WT-495).
define runner_pid_file
p=$$(cat $(PID) 2>/dev/null); s=$$(sed 's/^.*) //' "/proc/$$p/stat" 2>/dev/null | cut -d' ' -f20); \
if [ -n "$$p" ] && [ -n "$$s" ] && kill -0 "$$p" 2>/dev/null && \
	[ $$(( $$(sed -n 's/^btime //p' /proc/stat) + s / $$(getconf CLK_TCK) )) -le $$(( $$(stat -c %Y $(PID) 2>/dev/null || echo 0) + 1 )) ]; then \
	echo "$$p"; fi
endef

# The pid of the supervisor pid file, when that process is alive, and it is the loop or its session has a
# "cli.ts supervise" process. The loop counts also while it starts the supervisor again. Else nothing: after an exit,
# the system can give the pid to a new process.
define supervisor_pid_file
p=$$(cat $(SUPERVISOR_PID) 2>/dev/null); \
if [ -n "$$p" ] && kill -0 "$$p" 2>/dev/null && { pgrep -s "$$p" -f "cli.ts supervise" >/dev/null || \
	case "$$(tr '\0' ' ' <"/proc/$$p/cmdline" 2>/dev/null)" in *"$(SUPERVISOR_LOOP_SCRIPT) "*) true ;; *) false ;; esac; }; then echo "$$p"; fi
endef

# A supervisor outside the loop (no SUPERVISOR_LOOP=1 in its /proc/<pid>/environ) does not exit with 75. An environ
# that cannot be read or that is empty does not count: the process exited, for example with 75 in the loop, or it is a
# process of another user, for example of sudo make supervisor. make up and
# make runner then start a detached handover: it waits for the end of the ops run (WAIT_OPS_IDLE), then runs make
# supervisor, which starts the loop. The target goes on at once: the ops run of the old supervisor runs it. No second
# handover. The make supervisor of the handover gets the command-line variables through MAKEFLAGS.
# The start waits for the pid file of the handover, or for the end of the handover. $! is the pid of the handover: the
# recipe shell has no job control, so the background process is not a process group leader, and setsid does not fork.
define handover_supervisor
h=$$(cat $(SUPERVISOR_HANDOVER_PID) 2>/dev/null); \
if [ -n "$$h" ] && kill -0 "$$h" 2>/dev/null && \
	case "$$(tr '\0' ' ' <"/proc/$$h/cmdline" 2>/dev/null)" in *" $(HANDOVER_MARK)"*) true ;; *) false ;; esac; then \
	echo "supervisor: the handover $$h runs, no second one"; \
else \
	outside=""; for p in $$($(supervisor_pids)); do \
		e=$$(tr '\0' '\n' 2>/dev/null <"$(PROC)/$$p/environ") && [ -n "$$e" ] || continue; \
		printf '%s\n' "$$e" | grep -qx 'SUPERVISOR_LOOP=1' || outside="$$outside $$p"; \
	done; \
	if [ -n "$$outside" ]; then \
		mkdir -p $(DATA); rm -f $(SUPERVISOR_HANDOVER_PID); \
		setsid sh -c 'echo $$$$ > $(SUPERVISOR_HANDOVER_PID); \
			echo "supervisor handover $$$$: waits for the end of the ops run"; \
			if $(WAIT_OPS_IDLE); then $(MAKE) --no-print-directory -C $(CURDIR) supervisor; \
			else echo "supervisor handover $$$$: the wait failed. The supervisor stays outside the loop."; fi; \
			rm -f $(SUPERVISOR_HANDOVER_PID)' $(HANDOVER_MARK) </dev/null >>$(SUPERVISOR_LOG) 2>&1 & h=$$!; \
		hp=""; for i in $$(seq $$(($(SUPERVISOR_START_TIMEOUT) * 10))); do \
			hp=$$(cat $(SUPERVISOR_HANDOVER_PID) 2>/dev/null); [ -n "$$hp" ] && break; \
			kill -0 $$h 2>/dev/null || break; sleep 0.1; \
		done; \
		if [ -n "$$hp" ]; then \
			echo "supervisor: not in the loop:$$outside. The handover $$hp waits for the end of the ops run, then starts the supervisor again in the loop. Log in $(SUPERVISOR_LOG)"; \
		elif ! kill -0 $$h 2>/dev/null; then \
			echo "supervisor: not in the loop:$$outside. The handover $$h ended. Log in $(SUPERVISOR_LOG)"; \
		else echo "supervisor: not in the loop:$$outside. The handover has no pid file after $(SUPERVISOR_START_TIMEOUT) s. Log in $(SUPERVISOR_LOG)"; fi; \
	fi; \
fi
endef

# The drain of the runner of the team before stop_runner (WT-818): cli drain writes the drain record, waits, and removes
# it. It exits 0 also when it does not drain, so the stop goes on. On Ctrl-C it exits 130: make stops, and the runner
# does not restart. With DRAIN=0, or when no runner of the checkout runs, no drain: for example in a worktree with no
# runner. The api is WATCHTOWER_API_URL, the api of the runner.
define drain_runner
if [ "$(DRAIN)" = 0 ]; then echo "runner: no drain, DRAIN=0."; \
elif [ -z "$$($(runner_pid_file))$$($(runner_pids))" ]; then echo "runner: no drain, no runner of this checkout runs."; \
else WATCHTOWER_TEAM='$(WATCHTOWER_TEAM)' $(DRAIN_RUNNER); fi
endef

# Stop each runner of the checkout (the pid file and runner_pids) and its session. SIGTERM goes to a
# session leader or a process group, so the runner interrupts its runs (WT-32), then SIGKILL after
# STOP_TIMEOUT. A shell that started the runner stays. The stop first lists the running runs that are
# not ops runs, and signals a pid only while its start time is the same (WT-495). STOP_HOOK, on the
# command line, is a shell file that the stop sources after the scan. See docs/runner.md.
define stop_runner
pid=$$(cat $(PID) 2>/dev/null); sids=""; tops=""; procs=""; others=""; exited=""; starts=""; \
st() { sed 's/^.*) //' "/proc/$$1/stat" 2>/dev/null | cut -d' ' -f20; }; \
known() { case " $$starts " in *" $$1:"*) ;; *) false ;; esac; }; \
rec() { known "$$1" && return 0; s=$$(st "$$1"); [ -z "$$s" ] || starts="$$starts $$1:$$s"; }; \
same() { s=$$(st "$$1"); [ -n "$$s" ] && case " $$starts " in *" $$1:$$s "*) ;; *) false ;; esac; }; \
other() { s=$$(st "$$1"); [ -n "$$s" ] && case " $$starts " in *" $$1:$$s "*) false ;; esac; }; \
if [ -n "$$pid" ] && [ "$$($(runner_pid_file))" = "$$pid" ]; then sids="$$pid"; rec "$$pid"; fi; \
tree() { echo "$$1:$$(st "$$1")"; for c in $$(pgrep -P "$$1"); do tree "$$c"; done; }; \
add() { for e in $$(tree "$$1"); do [ -n "$${e#*:}" ] || continue; procs="$$procs $${e%%:*}"; known "$${e%%:*}" || starts="$$starts $$e"; done; }; \
me=$$(ps -o pgid= -p $$$$ | tr -d ' '); \
term() { same "$$1" || return 0; g=$$(ps -o pgid= -p "$$1" 2>/dev/null | tr -d ' '); \
	if [ "$$g" = "$$1" ] && [ "$$g" != "$$me" ]; then kill -TERM "-$$g" 2>/dev/null; else kill -TERM "$$1" 2>/dev/null; fi; }; \
found=" $$($(runner_pids) | tr '\n' ' ') "; \
for p in $$found; do rec "$$p"; done; \
for p in $$found; do \
	case "$$found" in *" $$(ps -o ppid= -p "$$p" 2>/dev/null | tr -d ' ') "*) continue ;; esac; \
	sid=$$(ps -o sid= -p "$$p" 2>/dev/null | tr -d ' '); [ -n "$$sid" ] || continue; \
	tops="$$tops $$p"; \
	case " $$sids " in *" $$sid "*) continue ;; esac; \
	tty=$$(ps -o tty= -p "$$sid" 2>/dev/null | tr -d ' '); \
	ppid=$$(ps -o ppid= -p "$$p" 2>/dev/null | tr -d ' '); \
	if [ -n "$$tty" ] && [ "$$tty" != "?" ]; then add "$$p"; \
	elif ! kill -0 "$$sid" 2>/dev/null; then exited="$$exited $$p"; add "$$p"; \
	elif [ "$$sid" != "$$ppid" ] && [ "$$sid" != "$$p" ]; then \
		others="$$others $$p"; add "$$p"; \
	else sids="$$sids $$sid"; rec "$$sid"; fi; \
done; \
$(if $(filter command line,$(origin STOP_HOOK)),. "$(STOP_HOOK)";) \
if [ -n "$$sids$$procs" ]; then \
	running=""; \
	if list=$$(curl -fsS --max-time $(LIST_TIMEOUT) $${WATCHTOWER_TOKEN:+-H "Authorization: Bearer $$WATCHTOWER_TOKEN"} \
		"$$WATCHTOWER_API_URL/runs?status=running" 2>/dev/null); then \
		running=$$(printf '%s' "$$list" \
			| jq -r '.[] | select(.status == "running" and .kind != "ops") | "  \(.id) \(.issue // "no issue") \(.kind // "from status")"' 2>/dev/null); \
	else echo "runner: no list of the running runs: the api did not answer in $(LIST_TIMEOUT) s or answered with an error"; fi; \
	if [ -n "$$running" ]; then echo "runner restart stops these running runs:"; echo "$$running"; fi; \
	for sid in $$sids; do \
		echo "runner: stopping $$sid"; \
		if same "$$sid"; then kill -TERM "$$sid" 2>/dev/null; \
		else for p in $$tops; do [ "$$(ps -o sid= -p "$$p" 2>/dev/null | tr -d ' ')" = "$$sid" ] && term "$$p"; done; fi; \
	done; \
	for p in $$tops; do case " $$procs " in *" $$p "*) \
		case " $$others " in *" $$p "*) echo "runner: stopping $$p, in the session of another process" ;; *) \
		case " $$exited " in *" $$p "*) echo "runner: stopping $$p, in a session whose leader exited" ;; \
		*) echo "runner: stopping $$p, in the session of a terminal" ;; esac ;; esac; term "$$p" ;; esac; done; \
	left() { for sid in $$sids; do other "$$sid" || ! pgrep -s "$$sid" >/dev/null || return 0; done; \
		for p in $$procs; do same "$$p" && return 0; done; return 1; }; \
	i=0; while left && [ $$i -lt $$(($(STOP_TIMEOUT) * 10)) ]; do sleep 0.1; i=$$((i + 1)); done; \
	if left; then \
		echo "runner: no exit after $(STOP_TIMEOUT) s, SIGKILL"; \
		for sid in $$sids; do other "$$sid" || pkill -KILL -s "$$sid"; done; \
		for p in $$procs; do same "$$p" && kill -KILL "$$p" 2>/dev/null; done; \
		i=0; while left && [ $$i -lt 10 ]; do sleep 0.1; i=$$((i + 1)); done; \
	fi; \
fi; \
rm -f $(PID)
endef
