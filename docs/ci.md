# CI

The check `CI / Watch Tower` (`.github/workflows/ci.yml`) runs on a GitHub-hosted runner or on a
RunsOn runner. [RunsOn](https://runs-on.com) is a CloudFormation stack in our own AWS account
and a GitHub App. It starts one EC2 runner for each job, so the job uses no GitHub-hosted minutes.

The repo variable `CI_RUNNER` selects the runner. A change of the variable needs no commit.

| `vars.CI_RUNNER` | The job runs on |
| -- | -- |
| `runs-on` | A RunsOn runner: 2 vCPU, x64, image `ubuntu24-full-x64`. The image matches `ubuntu-latest` and has Docker for the Postgres service and the shell tests. |
| Not set, or a different value | `ubuntu-latest` (GitHub-hosted) |

The RunsOn label is `runs-on=<run id>/runner=2cpu-linux-x64/image=ubuntu24-full-x64`. The run id
ties the runner to this workflow run. The AWS region is a property of the stack, not of the
workflow.

## Set up RunsOn

1. AWS: pick the account and the region. RunsOn recommends a dedicated AWS sub-account.
   Install the RunsOn CloudFormation stack (Flex) from the
   [RunsOn installation docs](https://runs-on.com/installation/flex/).
   In the stack parameters, put the GitHub account `buzdyk`, the license key and the email for
   alerts. Confirm the subscription email from AWS SNS.
2. GitHub: open the `RunsOnEntryPoint` URL from the stack outputs. On that page, register the
   RunsOn GitHub App on the account `buzdyk`. Install the App on `buzdyk/watchtower` only.
3. License: RunsOn is free for non-commercial use (open source, non-profit and personal
   non-commercial projects). The free license needs a public link back to runs-on.com.
   `buzdyk/watchtower` is private, so a link in the repo is not public: put the link on a
   public page, for example a public profile or site. Else, take a commercial license. A
   commercial license is a yearly fee, from EUR 300 a year. See
   [RunsOn pricing](https://runs-on.com/pricing/). Pick the license that applies.
4. Switch: set the repo variable `CI_RUNNER=runs-on` (Settings > Secrets and variables >
   Actions > Variables).
5. Check: open a PR, or re-run the check of a PR. The job log shows a runner name that starts
   with `runs-on`. The EC2 console shows the instance while the job runs.

## Fall back to GitHub-hosted runners

Delete the repo variable `CI_RUNNER`, or set it to `github`. The next run goes to
`ubuntu-latest`. Set `CI_RUNNER=runs-on` again to go back to RunsOn.

If the stack or the App is down, a job with `CI_RUNNER=runs-on` stays in the queue and the check
stays pending. GitHub cancels it after 24 hours. A change of the variable does not move a job
that is in the queue: do the fallback, then cancel the run and re-run it.

If the job is slower on RunsOn than on `ubuntu-latest`, change `2cpu-linux-x64` to
`4cpu-linux-x64` in the workflow and in `test/ci.sh`.
