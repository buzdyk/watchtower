# 0002. Watch Tower's web app is the decision surface; Linear is the queue

> [ADR 0008](0008-watch-tower-holds-the-spec-until-scoping-is-complete.md) changes when the spec goes into the Linear issue: Watch Tower holds the draft until scoping is complete.

Status: accepted
Date: 2026-10-23

## Context

The goal is to stay on top of technical decisions without working the task queue. The user
decides once on each new issue, and agents do the rest. Linear is good at holding and routing
work but not at presenting an agent's open questions, letting the user answer them, and getting
the asking agent back to work.

## Decision

- Scoping is broad and done by the user (with an agent) at the level of projects, milestones and
  rough issues.
- Watch Tower does not pick up work on its own. Each new issue in Backlog, Scoping or Todo (see
  [ADR 0003](0003-workflow-statuses.md)) becomes a sighting in the inbox. The user decides on each
  sighting: scope, dev or dismiss.
- Scope starts a watch on the issue with a scoping run. Dev starts a watch with a dev run, and only
  for an issue in Backlog or Todo (see [ADR 0003](0003-workflow-statuses.md)). The message is
  optional. It is the first user message of the run.
- A dismiss can have a message: the reason for the dismiss.
- A dismiss changes only Watch Tower, not Linear. A dismissed issue does not come back as a
  sighting. The user can start a watch from its issue page.
- The issues that exist at the first sync of their team do not become sightings. Such an issue
  becomes a sighting when Linear changes its status after the first sync of its team and the new
  status is Backlog, Scoping or Todo. An edit that keeps the status does not make it a sighting. An
  issue that moves to another team keeps the flag of its previous key. It becomes a sighting when
  the move comes after the first sync of its new team and gives it another status that is Backlog,
  Scoping or Todo.
- Every decision the agent cannot settle on its own becomes a question with options and a
  recommendation, shown in the Watch Tower web app. The user answers there and the same run
  resumes.
- Each watch has a chat on the watch page. The chat shows the agent's messages and the
  questions of the watch's runs in one timeline. An answered question stays in the timeline.
- Each new question has a run, so it has a chat. The api refuses a question without a run.
- The user answers a question in Inbox → Questions or in the watch chat.
- The inbox is Routing, Questions, Extractions and Asks. Routing shows the open sightings.
  Questions shows each open question with its answer form and a link to the chat of its watch.
  Extractions shows the extractions of all the watches, the unfiled ones first. Each extraction
  links to its watch. Asks shows the open actions that only the user can do, with Done, Dismiss
  and a link to the watch of each ask.
- Events is at `/events`, outside the inbox. Events shows the events of all runs: questions,
  decisions, run status and PRs. Each event of a run links to the chat of its watch.
- Routing shows in the nav only when it has open sightings or its load fails. On the Routing
  page it stays in the nav until the user goes to another page. The Routing page stays at all
  times.
- The answer form shows the context, the options with the recommendation, and a free-text
  answer. The issue page and Events show a question with a link to the chat of its watch, and
  no answer form.
- The start page of the web app is Needs you, at `/`, the first item of the nav. It is one list
  of the items that wait for the user, oldest first: open questions, open asks, open sightings,
  unfiled extractions, and watches in progress whose latest run failed. Each item links to the
  one place where the user acts on it. The page has no answer forms. Above the items, warnings
  show only when something is wrong: an issue sync of a team older than 10 minutes, a warning of
  a runner row, or a failed load. The counts of the inbox stay in the nav, and the runner rows
  stay on the Ops page.
- The agent writes the resulting spec into the Linear issue. Decisions at ground-rule level are
  also proposed as ADRs in `docs/adrs/`.
- The web app keeps a log of all decisions, linked to their issues and ADRs.
- Linear stays the queue and the record of work. How messages travel between agents and the web
  app (Linear agent sessions or our own store) is an implementation detail, not decided here.

## Consequences

- Watch Tower needs its own web app; a Linear-only setup is ruled out.
- The user's attention goes to Needs you, the inbox, the watch chats and the decision log. The user decides
  once on each new issue, as a sighting, and does not read the full queue.
- Scoping agents need repo access. A run pauses for an answer and resumes after it, as the same run.
