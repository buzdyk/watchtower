# The test PR of the release checks

Watch Tower owns the branch `watchtower/release-checks` and its PR (ADR 0027). A check run writes to this PR through its
test tools: review threads, PR comments, handoff and answer runs. The runner never merges it. When the PR closes, the
next check run opens a new one.
