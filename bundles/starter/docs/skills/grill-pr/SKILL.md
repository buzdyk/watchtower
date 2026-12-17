---
name: grill-pr
description: Review the diff of your own PR as its author, and repair what you find, before a reviewer reads it.
---

# Grill your own PR

Use this skill on a diff that you wrote. The argument is a PR number or a commit range. With no argument, the diff is the branch against its base.

## 1. Get the diff

- For a PR: `gh pr diff <pr>`, and `gh pr view <pr>` for its body.
- For a commit range: `git diff <range>`.
- With no argument: `git diff origin/<base>...HEAD`.

Read the issue or the spec of the change before you read the diff.

## 2. Check the diff

Read each changed file in full, not only the changed lines. Check these items:

1. Scope. Each item of the spec has its code. The diff has no change that the spec does not ask for.
2. Inputs. Try each new code path with an empty value, a very large value and a wrong type.
3. Failures. Each call that can fail has a result for the failure. No error is lost.
4. Repeats. A second call with the same input does no damage. Two calls at the same time do no damage.
5. Tests. Each change of behavior has a test that fails without the change. A test checks the result, not the mock.
6. Leftovers. The diff has no debug output, no dead code, no secret and no file that does not belong.
7. Text. No comment, doc or message became false because of the change.

## 3. Write the findings

Write one finding for each defect:

- the severity: `blocking` for a wrong result, lost data, a security defect or a change of behavior with no test, else `non-blocking`;
- the path and the line;
- the scenario: the input or the sequence of events, and what goes wrong;
- the fix.

Do not write a finding that you cannot give a scenario for.

## 4. Repair

1. Repair each blocking finding. Add the test that fails without the repair.
2. Repair a non-blocking finding when the repair is small. Else, file it as `docs/agents/runner-tools.md` says.
3. Run the tests of the files that you changed.
4. Read the diff of your repairs one time with the same list.

End with a report: each finding, what you did for it, and the tests that you ran.
