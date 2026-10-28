# Glossary

The names of Watch Tower. A change that adds or changes a name updates this table.

| Name | Meaning |
| -- | -- |
| Sighting | An issue on the Routing page of the inbox that waits for a decision. The user scopes it, starts dev on it, or dismisses it. Scope and dev start a watch on the issue. |
| Dashboard | The start page of the web app. It shows the number of open sightings and open questions, and links to each inbox page. |
| Inbox | Three pages in the nav. Routing: the open sightings that wait for a decision. Questions: the open agent questions. Events: the feed of runs, questions and pull requests. |
| Jev | An AI decision model of TypeSafe, released in September 2026. It gets a state and typed questions, and gives a probability for each answer. Watch Tower asks it for hints. |
| Hint | Jev's answer on an open sighting: dev or scoping, with P(dev). Dev only when P(dev) is 0.9 or more. Advice only: the user decides. |
| Watch | All the work on one topic or ticket: messages, runs, extractions, an optional linked issue, and its pull request: the PR that a run opens, or the open PR of the branch that a handoff or merge run takes. The user marks it done, or the merge of its PR does: once each minute the runner reads the PR of each open watch, and a merged PR ends the watch after the same checks as Mark done. The merge ends a watch only once, so a watch that the user reopens stays open. A PR that closes without a merge does not end the watch. |
| Run | One agent conversation inside a watch, from the claim to its end and each resume after it. A watch can have several, for example a scoping run and then a dev run. Kind: scoping, implementation, review, handoff, merge (ADR 0013: merges `main` into the branch of the open PR) or chat (ADR 0011: the run of a chat). Status: queued, running, waiting (for an answer), interrupted (the runner stopped before the turn ended, and the runner resumes the run), done or failed. It holds the Agent SDK session ID and the last heartbeat. Questions, wakeups, drafts and reviews point to it. |
| Messages | The messages of a watch, from the user and from its runs. A tab of the watch page. ADRs before 0011 call them the chat. |
| Chat | A watch that starts without an issue, with write access to the primary checkout of the runner. Its runs have the kind `chat`, also after a link to an issue. A person leads it and marks it done. One chat at a time is open (ADR 0011). |
| Extraction | Unfiled work that an agent found in a watch. A tab of the watch page. The user files it to Linear or drops it. Scope and Dev also file it, and then start a watch on the new issue: Scope makes the issue in Scoping and starts a scoping run, Dev makes it in Todo and starts an implementation run. The card of the filed extraction links to that watch. When the latest run of the watch has a worktree, the user can also fix it here. Status: unfiled, filed, dropped, fixing or fixed. Fix here makes it fixing: a user message tells the agent of the latest run to fix it on the branch of the watch. The agent pushes the fix and calls `fix_extraction`. The extraction is then fixed, and the card shows the commit. When the fix does not come, the user sets a fixing extraction back to unfiled. |
| Epic | A parent issue and its sub-issues, one level. A single issue is an epic without children. One scoping run scopes the whole epic. |
| Draft | The spec documents of an epic that Watch Tower holds during scoping (ADR 0008). One document for each issue or proposed child. A tab of the watch page, only in a watch with an issue. |
