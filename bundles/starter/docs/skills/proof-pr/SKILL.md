---
name: proof-pr
description: Record the proof of a PR on its Linear issue. A web change gets screenshots or a video, other changes get commands and their output.
---

# Record the proof of a PR

The proof shows a reviewer that each claim of the PR is true on the head of the branch. The arguments are the PR number and, as an option, the word `output`.

- With no `output`: a web change gets a screenshot or a video. Each other change gets its commands and their output.
- With `output`: the proof is only commands and their output. Take no screenshot and no video.

## 1. List the claims

1. Read the body of the PR and its issue: `gh pr view <pr> --json body,headRefOid`.
2. Write one line for each claim: what a user or a caller can see after the change.
3. Check that HEAD of the worktree is the head of the PR. The proof is about that sha.

## 2. Show each claim

For a claim that a command can show:

1. Run the command one time on the head. Use the commands that `AGENTS.md` of the repo names.
2. Keep the command and what it printed. Cut long output to the lines that show the claim, and say that you cut it.
3. For a fix, show the test of the fix, and say which test it is.

For a claim of a web change, with no `output` argument:

1. Start the app of the worktree as `AGENTS.md` of the repo says.
2. Open the page in a browser tool, in the state that the claim names.
3. Take a screenshot. Take a video when the claim is a sequence of steps.
4. Write each file to a path that git ignores.

When a claim is false, stop the proof of that claim. Report the defect: the claim, what you did and what you saw.

## 3. Write the proof

1. Call `upload_proof` for each screenshot and each video. It returns the URL of the file.
2. Delete each uploaded file from the worktree.
3. Write the section of this proof in Markdown: the PR, the sha, the date, then each claim with its command and output, or its image.
4. For the first proof of the issue, call `save_issue_document` with the title `Proof` and the section. Keep the ID and the URL.
5. For a later proof, call `save_issue_document` with that ID, `append: true` and the new section. The sections stay in the order of the proofs.
6. Never put the value of a secret in the proof.

## 4. Link the proof

1. Read the body of the PR again.
2. Add a line `Proof: <URL of the document>` at its end, or change the line that is there.
3. Set the body as `docs/agents/runner-tools.md` says for the PR body.

End with a report: the URL of the document, each claim with its result, and each defect.
