# Watch Tower stack: the API, the web app, the database and the browser in compose, the runner
# detached in the devcontainer.
# make up, make down, make logs, make status, make runner, make supervisor, make worktree,
# make install, make prune, make host-check.
# make rebuild and make shell run on the host: they drive the devcontainer of this checkout.

# -p gives the project name of .env precedence over COMPOSE_PROJECT_NAME in the shell:
# without it, a worktree takes over the containers of the primary checkout.
# The test points ENV_FILE at a temp file.
ENV_FILE ?= .env
# The last line of a key wins, as with docker --env-file and compose.
env_of = $(shell sed -n 's/^$(2)=//p' $(1) 2>/dev/null | tail -n 1)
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
# The prune of make up keeps a network younger than this, in seconds.
NET_GRACE ?= 300
# make prune keeps containers that stopped less than this ago, and build cache younger than this.
# A whole number of h, m or s.
PRUNE_AGE ?= 72h
COMPOSE := BUILDX_NO_DEFAULT_ATTESTATIONS=1 $(DOCKER) compose $(if $(PROJECT),-p $(PROJECT))
SERVICES := watchtower-db watchtower-api watchtower-web watchtower-browser
RUNNER ?= pnpm --filter @watchtower/runner start serve
# The test points DATA at a temp dir.
DATA ?= .data
# The data dir of watchtower-db. compose.yaml mounts .data/pg.
PG := $(DATA)/pg
PID := $(DATA)/runner.pid
LOG := $(DATA)/runner.log
# The supervisor runs the ops runs (ADR 0017). The test points SUPERVISOR at a stub.
SUPERVISOR ?= pnpm --filter @watchtower/runner start supervise
SUPERVISOR_PID := $(DATA)/supervisor.pid
SUPERVISOR_LOG := $(DATA)/supervisor.log
# Seconds to wait after SIGTERM, then SIGKILL.
STOP_TIMEOUT ?= 10
# The cwd of a runner process of this checkout: pnpm runs cli.ts in the runner package. A runner of a
# worktree has its cwd under .worktrees/, so the stop of this checkout leaves it alive.
# The test points RUNNER_CWD at a temp dir, so that it does not stop the runner of the checkout.
RUNNER_CWD ?= $(CURDIR)/packages/runner
# The devcontainer CLI. Set DEVCONTAINER=devcontainer to use an installed binary in place of npx.
DEVCONTAINER ?= npx --yes @devcontainers/cli@0.89.0

# A checkout is a worktree when its .git file points into a worktrees/ dir, or its git dir is not
# the common git dir. The .git file check also finds a worktree with a broken .git link. A submodule
# has a .git file too, but it points into modules/. Set WORKTREE=1 or WORKTREE= to override.
WORKTREE := $(shell { grep -qs '^gitdir: .*/worktrees/[^/]*$$' .git || \
	[ "$$(git rev-parse --path-format=absolute --git-dir 2>/dev/null)" != \
	"$$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" ]; } && echo 1)
# make up in a worktree starts no runner: the agent of a run does make up in its worktree.
# WORKTREE_RUNNER=1 asks for one. make runner starts one.
# The runner sets WATCHTOWER_RUN in the env of each run. A chat runs in the primary checkout of the
# runner, where the worktree check finds nothing. With the marker, make up starts no runner, also
# with WORKTREE_RUNNER=1, and make runner fails. make up and make down do not stop the runner
# either: the chat shares .data/runner.pid with the live runner, the stop ends the chat too, and
# with the marker nothing starts the runner again. In a worktree, a run then also keeps a runner
# that a person started there, and that runner talks to the new api of the make up.
UP_RUNNER := $(if $(WATCHTOWER_RUN),,$(if $(WORKTREE),$(filter 1,$(WORKTREE_RUNNER)),1))

# The runner reads the API URL and the token from its env. The port of .env wins over the
# shell, as the project name does. The token of the shell wins, as it does for compose.
# In a worktree, the API URL of the worktree also wins over the shell: a runner of a worktree
# never claims work from the primary api. The command line wins over .env.
# The port of the primary api is WATCHTOWER_API_PORT of the .env of the primary checkout, else
# 8100. That .env is next to the common git dir. When git gives no common dir, for example for a
# broken .git link, PRIMARY_ENV_FILE is empty and the port is 8100. Without the check, the file is
# .env, the .env of the worktree. The test points PRIMARY_ENV_FILE at a temp file.
# In a worktree, no runner starts when the port of the runner URL is empty or is the port of the
# primary api: a worktree .env without WATCHTOWER_API_PORT, a copy of the primary .env, or a
# WATCHTOWER_API_PORT of the primary api on the command line.
ENV_PORT := $(call env,WATCHTOWER_API_PORT)
WATCHTOWER_API_PORT := $(or $(ENV_PORT),8100)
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
PRIMARY_PORT := $(call nozeros,$(or $(foreach w,$(shell sed -n 's/^WATCHTOWER_API_PORT=//p' '$(PRIMARY_ENV_FILE)' 2>/dev/null),$(call digits,$(w))),8100))
NO_RUNNER_PORT := $(if $(and $(SET_PORT),$(URL_PORT)),,1)
PRIMARY_RUNNER_PORT := $(if $(NO_RUNNER_PORT),,$(filter $(PRIMARY_PORT),$(call nozeros,$(URL_PORT))))
endif

# watchtower-db runs as the user of make, so the files of .data/pg belong to that user and not to
# uid 70 of the image. Then a removal of the checkout needs no sudo. The shell sets UID, but not
# as an env value, so compose gets its own names.
WATCHTOWER_UID := $(shell id -u)
WATCHTOWER_GID := $(shell id -g)
export WATCHTOWER_UID WATCHTOWER_GID

.PHONY: up down runner supervisor logs status worktree install prune host-check rebuild shell

## Start or restart the stack: stop the runner (without WATCHTOWER_RUN), prune the watchtower-*
## networks, make .data/pg, compose up (db, api, web, browser), then start the runner, and the
## supervisor when it does not run.
## In a worktree, no runner starts unless WORKTREE_RUNNER=1. With WATCHTOWER_RUN, no runner starts.
## The supervisor starts under the same conditions as the runner. make up never stops it: the
## supervisor runs make up for the up action (ADR 0017).
## With WATCHTOWER_RUN, the runner does not stop: a run of the runner never stops the runner (see
## UP_RUNNER).
## Without WATCHTOWER_RUN, the runner stops first: an old runner must not claim a run from a new
## api that it cannot read.
## Without WATCHTOWER_RUN, if compose fails, no runner runs until the next make up or make runner.
## --renew-anon-volumes gives each container the node_modules of the new image. Without it, a
## recreated container keeps the old anonymous node_modules volumes and misses a new package.
## The prune removes each watchtower-* network with no container, running or stopped. Each network
## holds a subnet of the Docker address pools: leftover networks use up the pools, and compose up
## fails. A stopped container needs its network to start again, so its network stays. A network
## younger than NET_GRACE seconds (default 300) stays too: it can belong to the compose up of
## another worktree that has not yet made its containers.
## The mkdir comes before compose up: else Docker makes .data/pg as root for the bind mount, and
## watchtower-db cannot write to it.
up:
ifneq ($(WATCHTOWER_RUN),)
	@echo "runner: not stopped, WATCHTOWER_RUN is set: a run of the runner made this call."
else
	@$(stop_runner)
endif
	@$(prune_networks)
	@mkdir -p $(PG)
	$(COMPOSE) up -d --build --renew-anon-volumes $(SERVICES)
ifeq ($(UP_RUNNER),1)
	@$(start_runner)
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

## Restart the runner only. In a worktree too, against the api of the worktree.
## With WATCHTOWER_RUN, it fails and does not stop or start a runner.
runner:
	@$(refuse_run)
	@$(stop_runner)
	@$(start_runner)

## Restart the supervisor only: the process that runs the ops runs (ADR 0017). Only this target
## stops the supervisor. make up, make down and make runner leave it alive: the supervisor runs make
## up and make runner for the ops actions. With WATCHTOWER_RUN, it fails and does not stop or start
## a supervisor. The stop interrupts the ops run in a turn, and the new supervisor resumes it.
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

## The compose services with their health, the runner pid of the pid file, and each runner process of
## the checkout with its session. "runner: not running" when there is none. The same for the
## supervisor.
status:
	@$(COMPOSE) ps $(SERVICES)
	@pid=$$(cat $(PID) 2>/dev/null); pids=$$($(runner_pids)); \
	if [ -n "$$pid" ] && kill -0 "$$pid" 2>/dev/null; then echo "runner: $$pid (pid file)"; \
	elif [ -z "$$pids" ]; then echo "runner: not running"; fi; \
	for p in $$pids; do \
		echo "runner process: $$p, session $$(ps -o sid= -p "$$p" | tr -d ' '): $$(tr '\0' ' ' <"/proc/$$p/cmdline" 2>/dev/null)"; \
	done
	@pid=$$(cat $(SUPERVISOR_PID) 2>/dev/null); pids=$$($(supervisor_pids)); \
	if [ -n "$$pid" ] && kill -0 "$$pid" 2>/dev/null; then echo "supervisor: $$pid (pid file)"; \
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
## filesystem has its own store and lock. See scripts/install-deps.
install:
	scripts/install-deps

## Free the space of the docker-in-docker: remove the containers that stopped more than PRUNE_AGE
## ago (default 72h), the build cache older than PRUNE_AGE, and the anonymous volumes that no
## container uses. [PRUNE_AGE=<N>h|<N>m|<N>s]
## A person runs it. No running container, named volume, image, network or bind mount is touched.
## A container that never started is removed when it was created more than PRUNE_AGE ago.
## The container step prints the name of each container that it removes and their number. The other
## steps print the space that Docker freed. A failed step warns and the next step runs; make prune
## then exits non-zero. With WATCHTOWER_RUN, it fails and no step runs: an agent must not remove the
## data of other stacks.
prune:
	@if [ -n "$(WATCHTOWER_RUN)" ]; then \
		echo "prune: not run, WATCHTOWER_RUN is set: a run of the runner never removes the data of other stacks." >&2; \
		exit 1; \
	fi; \
	age="$(PRUNE_AGE)"; n=$${age%[hms]}; \
	case "$$n" in ''|*[!0-9]*) n= ;; esac; \
	if [ -z "$$n" ] || [ "$$n" = "$$age" ]; then \
		echo "prune: PRUNE_AGE must be a whole number of h, m or s" >&2; exit 1; \
	fi; \
	case "$$age" in *h) max=$$(expr "$$n" \* 3600) ;; *m) max=$$(expr "$$n" \* 60) ;; *) max=$$(expr "$$n" + 0) ;; esac; \
	if ! $(DOCKER) info >/dev/null 2>&1; then echo "prune: docker is not reachable" >&2; exit 1; fi; \
	failed=; \
	$(prune_containers); \
	echo "prune: anonymous volumes that no container uses"; \
	$(DOCKER) volume prune -f || { echo "prune: warning, the volume prune failed" >&2; failed=1; }; \
	echo "prune: build cache older than $(PRUNE_AGE)"; \
	$(DOCKER) builder prune -f --filter "until=$(PRUNE_AGE)" || \
		{ echo "prune: warning, the build cache prune failed" >&2; failed=1; }; \
	[ -z "$$failed" ]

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

# setsid makes the runner the leader of a new session, so a closed terminal does not stop it.
# The session leader writes its own pid: setsid forks when it is already a process group leader.
# env -u removes the state of make from the env of the runner. Without it, the runner gives
# WORKTREE_RUNNER=1, DATA, ENV_FILE and PRIMARY_ENV_FILE to the agent of a run. Then a make up of
# the agent in its worktree starts a runner, or stops the runner of this checkout.
define start_runner
if [ -n "$(NO_RUNNER_PORT)" ]; then \
	echo "runner: not started, $(ENV_FILE) has no WATCHTOWER_API_PORT. A worktree runner needs the port of the worktree api." >&2; \
	exit 1; \
fi; \
if [ -n "$(PRIMARY_RUNNER_PORT)" ]; then \
	echo "runner: not started, port $(PRIMARY_RUNNER_PORT) is the port of the primary api ($(or $(PRIMARY_ENV_FILE),no primary .env: the default port 8100)). A worktree runner needs the port of the worktree api." >&2; \
	exit 1; \
fi; \
mkdir -p $(DATA); \
env -u MAKEFLAGS -u MFLAGS -u MAKELEVEL -u WORKTREE -u WORKTREE_RUNNER -u DATA -u ENV_FILE -u PRIMARY_ENV_FILE \
	setsid sh -c 'echo $$$$ > $(PID); exec nohup $(RUNNER)' </dev/null >>$(LOG) 2>&1 & \
for i in 1 2 3 4 5 6 7 8 9 10; do [ -s $(PID) ] && break; sleep 0.1; done; \
echo "runner: $$(cat $(PID)), log in $(LOG)"
endef

# The supervisor starts as the runner does: detached in a session of its own, with no state of make in
# its env, and only against the api of this checkout. A command of an ops action runs in that session.
# A runner that make up or make runner starts there leads its own session, so a stop of the supervisor
# leaves it alive. In a worktree, the supervisor gets WORKTREE_RUNNER=1: its make up then starts a runner.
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
env -u MAKEFLAGS -u MFLAGS -u MAKELEVEL -u WORKTREE -u WORKTREE_RUNNER -u DATA -u ENV_FILE -u PRIMARY_ENV_FILE \
	$(if $(WORKTREE),WORKTREE_RUNNER=1) setsid sh -c 'echo $$$$ > $(SUPERVISOR_PID); exec nohup $(SUPERVISOR)' </dev/null >>$(SUPERVISOR_LOG) 2>&1 & \
for i in 1 2 3 4 5 6 7 8 9 10; do [ -s $(SUPERVISOR_PID) ] && break; sleep 0.1; done; \
echo "supervisor: $$(cat $(SUPERVISOR_PID)), log in $(SUPERVISOR_LOG)"
endef

# make up starts the supervisor only when no supervisor of the checkout runs: the process of the pid file, or
# a supervisor process (supervisor_pids). The supervisor runs make up itself, and that make up must not start a
# second one.
define start_supervisor_once
pid=$$(cat $(SUPERVISOR_PID) 2>/dev/null); \
if [ -n "$$pid" ] && kill -0 "$$pid" 2>/dev/null && pgrep -s "$$pid" -f "cli.ts supervise" >/dev/null; then \
	echo "supervisor: $$pid runs, not restarted. Use make supervisor to restart it."; \
elif [ -n "$$($(supervisor_pids))" ]; then \
	echo "supervisor: runs outside the pid file, not restarted. Use make supervisor to restart it."; \
else $(start_supervisor); fi
endef

# The pids of the supervisor processes of this checkout: each process whose cwd is RUNNER_CWD and whose
# command line has "cli.ts supervise". runner_pids does not find them: they have no "cli.ts serve".
define supervisor_pids
for p in /proc/[0-9]*; do \
	[ "$$(readlink "$$p/cwd" 2>/dev/null)" = "$(RUNNER_CWD)" ] || continue; \
	case "$$(tr '\0' ' ' <"$$p/cmdline" 2>/dev/null)" in *"cli.ts supervise"*) echo "$${p#/proc/}" ;; esac; \
done
endef

# Stop the supervisor of the pid file and each supervisor process of the checkout. The pid of the pid file
# counts only when its session has a supervisor process: a pid can go to a new process. SIGTERM goes to the
# leader of the session of the pid file, as for the runner: pnpm gives it to the supervisor. The top
# supervisor process of each tree outside that session gets SIGTERM itself: tsx gives it to node, and a
# second SIGTERM to node stops it before its clean stop. After STOP_TIMEOUT, SIGKILL goes to the session of the
# pid file and to each supervisor process that is left.
define stop_supervisor
pid=$$(cat $(SUPERVISOR_PID) 2>/dev/null); sid=""; \
if [ -n "$$pid" ] && kill -0 "$$pid" 2>/dev/null && pgrep -s "$$pid" -f "cli.ts supervise" >/dev/null; then sid=$$pid; fi; \
found=" $$($(supervisor_pids) | tr '\n' ' ') "; procs=""; tops=""; for p in $$found; do \
	[ -n "$$sid" ] && [ "$$(ps -o sid= -p "$$p" 2>/dev/null | tr -d ' ')" = "$$sid" ] && continue; \
	procs="$$procs $$p"; \
	case "$$found" in *" $$(ps -o ppid= -p "$$p" 2>/dev/null | tr -d ' ') "*) continue ;; esac; \
	tops="$$tops $$p"; \
done; \
if [ -n "$$sid$$procs" ]; then \
	echo "supervisor: stopping$${sid:+ $$sid}$$tops"; \
	[ -z "$$sid" ] || kill -TERM "$$sid" 2>/dev/null; \
	for p in $$tops; do kill -TERM "$$p" 2>/dev/null; done; \
	left() { { [ -n "$$sid" ] && pgrep -s "$$sid" >/dev/null; } && return 0; for p in $$procs; do kill -0 "$$p" 2>/dev/null && return 0; done; return 1; }; \
	i=0; while left && [ $$i -lt $$(($(STOP_TIMEOUT) * 10)) ]; do sleep 0.1; i=$$((i + 1)); done; \
	if left; then \
		echo "supervisor: no exit after $(STOP_TIMEOUT) s, SIGKILL"; \
		[ -z "$$sid" ] || pkill -KILL -s "$$sid"; \
		for p in $$procs; do kill -KILL "$$p" 2>/dev/null; done; \
	fi; \
fi; \
rm -f $(SUPERVISOR_PID)
endef

# The container step of make prune. The until filter of container prune compares the creation
# time, so the step selects by FinishedAt, or by Created for a container that never started.
# rm has no -f, so a container that started after the ps stays. A zero time, or a time that date
# cannot read, keeps it.
define prune_containers
echo "prune: containers that stopped more than $(PRUNE_AGE) ago"; \
if ! ids=$$($(DOCKER) ps -aq --filter status=exited --filter status=created --filter status=dead) || \
	! rows=$$([ -z "$$ids" ] || $(DOCKER) inspect -f '{{.Id}} {{.State.Status}} {{.Created}} {{.State.FinishedAt}} {{.Name}}' $$ids); then \
	echo "prune: warning, the container prune failed" >&2; failed=1; \
else \
	now=$$(date +%s); \
	old=$$(printf '%s\n' "$$rows" | while read -r id status created finished name; do \
		case "$$status" in created) at=$$created ;; exited|dead) at=$$finished ;; *) continue ;; esac; \
		if [ -z "$$at" ] || [ "$$at" = 0001-01-01T00:00:00Z ] || ! t=$$(date -d "$$at" +%s 2>/dev/null); then \
			echo "prune: kept $$id, the age check failed" >&2; continue; \
		fi; \
		[ $$((now - t)) -gt $$max ] && echo "$$id $${name#/}"; \
	done); \
	removed=; \
	if [ -n "$$old" ]; then \
		removed=$$($(DOCKER) rm $$(printf '%s\n' "$$old" | cut -d' ' -f1)) || \
			{ echo "prune: warning, the container prune failed" >&2; failed=1; }; \
	fi; \
	count=0; \
	for id in $$removed; do \
		echo "prune: removed $$(printf '%s\n' "$$old" | awk -v id="$$id" '$$1 == id { print $$2 }')"; \
		count=$$((count + 1)); \
	done; \
	echo "prune: containers removed: $$count"; \
fi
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
# started, or that started when the pid file held another pid, has no pid in it (WT-436).
define runner_pids
for p in /proc/[0-9]*; do \
	[ "$$(readlink "$$p/cwd" 2>/dev/null)" = "$(RUNNER_CWD)" ] || continue; \
	case "$$(tr '\0' ' ' <"$$p/cmdline" 2>/dev/null)" in *"cli.ts serve"*) echo "$${p#/proc/}" ;; esac; \
done
endef

# Stop the runner of the pid file and each runner process of the checkout (runner_pids), with their
# sessions. SIGTERM goes to the leader of each session, then the stop waits until each session exits.
# After STOP_TIMEOUT it sends SIGKILL to the session, and waits up to 1 s more for it to go. pnpm runs
# the script in a process group of its own, so the wait and the SIGKILL go by session, not by group.
# Only the leader gets SIGTERM: pnpm gives it to the runner, and a second SIGTERM would kill the runner
# before it interrupts its runs.
# The script of pnpm ("sh -c"), tsx and node have "cli.ts serve" in their command line. pnpm does not.
# Only the top one of each tree counts. The session of the pid file, and a session whose leader is the
# top runner process or its parent (pnpm), holds only the runner: setsid started it for the runner. A
# session whose leader exited can hold other processes: the stop does that as for a terminal. It sends
# SIGTERM to the process group of each top runner process, and SIGKILL only to the top process and its
# children, not to the session. A runner that started in a terminal has the session of the shell of the
# terminal. The stop does not kill that shell: it sends SIGTERM to the process group of the top runner
# process, then waits, and then sends SIGKILL to the top process and its children. The script of pnpm
# does not give a SIGTERM to tsx, so SIGTERM to the script only does not stop the runner (WT-436). pnpm
# starts the script in a process group of its own, and tsx gives a SIGTERM to node only when node did
# not get it. When the top process does not lead its group, or the group is the group of the make
# shell, only the top process gets SIGTERM.
# A session without a terminal whose leader is alive and is not the top runner process or its parent
# (pnpm) is the session of another process: for example a shell that started the runner in the
# background. The stop does that as for a terminal, so that it does not give SIGTERM to that leader or
# SIGKILL to the other processes of its session.
# Runs that are running when the runner stops are lost until WT-32 resumes them. An api from before
# the status filter lists every run, so jq keeps only the running ones.
# A pid can go to a new process after the runner exits (WT-495). The stop records the start time
# (field 22 of /proc/<pid>/stat) of each pid when it first finds it, and signals a pid only when the
# start time is the same. The process of the pid file is the runner only when it started at or before
# the mtime of the file, plus 1 s for the 1 s resolution of btime and the mtime. STOP_HOOK, when it is
# on the command line of make, is a shell file that the stop sources after the scan.
define stop_runner
pid=$$(cat $(PID) 2>/dev/null); sids=""; tops=""; procs=""; others=""; exited=""; starts=""; \
st() { sed 's/^.*) //' "/proc/$$1/stat" 2>/dev/null | cut -d' ' -f20; }; \
known() { case " $$starts " in *" $$1:"*) ;; *) false ;; esac; }; \
rec() { known "$$1" && return 0; s=$$(st "$$1"); [ -z "$$s" ] || starts="$$starts $$1:$$s"; }; \
same() { s=$$(st "$$1"); [ -n "$$s" ] && case " $$starts " in *" $$1:$$s "*) ;; *) false ;; esac; }; \
other() { s=$$(st "$$1"); [ -n "$$s" ] && case " $$starts " in *" $$1:$$s "*) false ;; esac; }; \
born() { s=$$(st "$$1"); [ -n "$$s" ] && echo $$(( $$(sed -n 's/^btime //p' /proc/stat) + s / $$(getconf CLK_TCK) )); }; \
if [ -n "$$pid" ] && kill -0 "$$pid" 2>/dev/null && b=$$(born "$$pid") && \
	[ "$$b" -le $$(( $$(stat -c %Y $(PID) 2>/dev/null || echo 0) + 1 )) ]; then sids="$$pid"; rec "$$pid"; fi; \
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
	running=$$(curl -fsS --max-time 5 $${WATCHTOWER_TOKEN:+-H "Authorization: Bearer $$WATCHTOWER_TOKEN"} \
		"$$WATCHTOWER_API_URL/runs?status=running" 2>/dev/null \
		| jq -r '.[] | select(.status == "running") | "  \(.id) \(.issue // "no issue") \(.kind // "from status")"' 2>/dev/null); \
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
