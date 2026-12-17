# 0043. Watch Tower has no release checks

Status: accepted
Date: 2026-12-17

## Context

[ADR 0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md) lets an agent record a
check that it can do only after the PR is on `main` and live. A release then starts a check run.
[ADR 0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md) gives that run a test PR
to write to.

The feature does not pay for itself:

- The asks of the check runs pile up. On 2026-12-17, 13 are open.
- Each release can open a test PR, with its branch, its Linear issue and its watch.
- The feature has code in four packages.

## Decision

Watch Tower has no release checks.

- No run records a check. `record_check` does not exist.
- No release and no route starts a check run. The run kind `check` stays only as a historic
  value of the check runs that ended. No new run has it.
- No test PR exists.
- A check that an agent can do only after the release goes in the proof of the PR, as a step that
  the user does. It does not go in an ask.

The 25 done check watches stay as history. The code is removed in the children of WT-1220, not by
this ADR.

### Rejected

- A hardcoded flag that is off. It leaves dead code in the claim, the run end, the settings and the
  merge check.
- A check as an ask. This is the pile of ADR 0024: the user gets one more ask for each PR.

## Consequences

- ADR 0024 and ADR 0027 are superseded. Their bodies stay.
- The hold paths `test-tools.ts`, `test-pr.ts` and `pr-url.ts` leave the default hold paths of
  [ADR 0036](0036-the-store-holds-the-runner-settings-of-each-team.md).
- The overseer merges a PR of any branch under the rule of
  [ADR 0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md).
- The ADRs 0003, 0009, 0023, 0025, 0026, 0028, 0030, 0033, 0034, 0036, 0038, 0040 and 0042 carry a
  note that names this ADR.
- The glossary has no row for the release check.

## Related

- ADRs: [0021](0021-the-runner-merges-a-pr-that-passes-the-merge-rule.md),
  [0024](0024-a-release-runs-the-release-checks-in-a-read-only-check-run.md),
  [0027](0027-a-check-run-writes-to-one-test-pr-through-the-runner.md),
  [0036](0036-the-store-holds-the-runner-settings-of-each-team.md).
