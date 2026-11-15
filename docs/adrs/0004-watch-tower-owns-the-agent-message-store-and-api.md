# 0004. Watch Tower owns the agent message store and API

Status: accepted
Date: 2026-10-23

## Context

[ADR 0002](0002-watch-tower-web-app-is-the-decision-surface.md) left open how messages travel
between agents and the web app: Linear agent sessions or a store of our own. Four kinds of
message travel between agents and the user, or between two agents: decision questions, PR review
findings, answers to those findings and chat messages from the user in a watch. Each kind can
resume an agent run.

## Decision

- Watch Tower will have one HTTP API and one store. The web app and all agents will use them.
  The API will cover:
  - runs: queue, claim, heartbeat, status;
  - questions: create, list, get, answer;
  - review findings: open a round on a PR at a pinned head sha, add findings, get a round;
  - review answers: answer a finding as fix, answer or file, in a thread;
  - review verdicts: the reviewer run accepts or disputes an answer, and closes the round at the
    head it covers;
  - chat messages: the user and the agents write in the chat of a watch.
- A run is the one record of an agent conversation, from the claim to its end and each resume
  after it. It holds the Agent SDK session ID.
- Agents reach the API only through an in-process Agent SDK MCP server (`watchtower` tools).
  Agents do not call the API through raw HTTP. The runner, not the model, supplies the run ID.
- PR review findings and answers will live in Watch Tower. A round will reach GitHub only when it
  is posted as one review.
- The answers to the questions of a waiting run resume it through one resume signal, when each of
  its questions has an answer. The run gets all the answers in one message. A complete set of
  answers to a review round resumes the waiting run through the same resume signal. When the
  reviewer run wrote every answer of the round since the last resume signal for a complete set of
  answers to the round, or disputes an answer that it wrote, no resume signal goes.
- A chat message from the user resumes the latest run of the watch through the same resume
  signal. A done or failed run that has an Agent SDK session ID runs again: the same run, not a new
  one. A run that waits for an answer keeps its open question and waits again after the reply.
- Only a handoff run opens and closes a review round. The run that opens a round is its reviewer.
  The api refuses the open of a round from a chat run with 400 (ADR 0038), and from a watch run of
  another kind with 403. It refuses the close with 403 from a run that is not the reviewer run of
  the round, and when that reviewer run is not a handoff run. The runner does not start a run of
  kind `review` yet.
- Linear agent sessions are not used. They do not hold review findings, and the web app is the
  decision surface.

## Consequences

- The tool input schemas and the API payloads must stay the same shape. A change to one is a
  change to the other.
- An agent that runs outside the runner (a plain Claude Code session) cannot use the API until
  the tools also ship as a standalone MCP server.
- GitHub shows a review round only after it is posted. The review loop between agents runs
  without it.
- Auto-merge reads the round state from Watch Tower, not from GitHub review threads.

## Related

- Issues: WT-16 (API, store, sessions), WT-17 (questions), WT-18 (review findings),
  WT-19 (review answers), WT-20 (Agent SDK tools), WT-102 (chat messages in a watch),
  WT-142 (sessions merge into runs).
