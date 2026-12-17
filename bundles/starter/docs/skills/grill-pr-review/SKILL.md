---
name: grill-pr-review
description: Review the PR of another person as the reviewer, and give the findings as one review.
---

# Review a PR

Use this skill on a diff that you did not write. The arguments are a PR number and, as an option, the paths or the commits to review. With no paths and no commits, review the full diff.

## 1. Read the PR

1. Pin the head: `gh pr view <pr> --json headRefOid,baseRefName,body`. Each finding is about that sha.
2. Read the issue of the PR. The body of the PR says what the change claims.
3. Read the diff: `gh pr diff <pr>`. Read each changed file in full where you review it.
4. Read the open threads: `scripts/open-threads <pr>`. Do not repeat a comment that a thread already has.

## 2. Try to break each claim

You do not trust the diff. For each claim of the PR, look for an input or a sequence of events that makes it false. Check these items:

1. The claim. The code does what the body and the issue say, for each case that they name.
2. The edges. Empty, missing, very large and repeated inputs have a correct result.
3. The failures. A failed call, a timeout and a stop in the middle leave correct data.
4. The callers. Each caller of a changed function still gets what it expects.
5. The tests. A test fails when you remove the change in your head. No test only repeats the code.
6. The risk. The change opens no secret, no path outside its directory and no command from user input.
7. The size. The diff has no work that belongs in another PR.

## 3. Write the findings

Each finding has these parts:

- a label: B1, B2 for blocking findings, N1, N2 for non-blocking findings;
- the path, the line and the side of the diff;
- the scenario: the input or the events, what the code does, and what is correct;
- the fix that you propose;
- for a blocking finding, the test that pins the fix.

A finding is blocking when the result is wrong, data is lost, the change is not safe, or changed behavior has no test. A matter of taste is not a finding.

## 4. Give the review

In a session with a user:

1. Show the draft findings to the user. Change or remove a finding as the user says.
2. Post the findings that stay as one GitHub review on the pinned sha, one comment for each finding.
3. The review asks for changes when it has a blocking finding. Else it is a comment.

In a run of the runner, post nothing to GitHub. `docs/agents/runner-tools.md` says where the findings go.

When you find no defect, say so, and say what you checked.
