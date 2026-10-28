# CI

The check `CI / Watch Tower` (`.github/workflows/ci.yml`) runs on a GitHub-hosted runner, on a
RunsOn runner or on the self-hosted runner on the Mac mini. [RunsOn](https://runs-on.com) is a
CloudFormation stack in our own AWS account and a GitHub App. It starts one EC2 runner for each
job, so the job uses no GitHub-hosted minutes.

The repo variable `CI_RUNNER` selects the runner. A change of the variable needs no commit.
The case of the value does not matter.

| `vars.CI_RUNNER` | The job runs on |
| -- | -- |
| `runs-on` | A RunsOn runner: 2 vCPU, x64, image `ubuntu24-full-x64`. The image matches `ubuntu-latest` and has Docker for the Postgres service. |
| `self-hosted` | A self-hosted runner with the labels `self-hosted`, `linux` and `arm64`: the runner in the Colima profile `ci` on the Mac mini. |
| Not set, or a different value (for example `selfhosted`) | `ubuntu-latest` (GitHub-hosted) |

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
stays pending. After 24 hours in the queue, GitHub ends the job and the check fails. A change of
the variable does not move a job that is in the queue: do the fallback, then cancel the run and
re-run it.

If the job is slower on RunsOn than on `ubuntu-latest`, change `2cpu-linux-x64` to
`4cpu-linux-x64` in the workflow and in `test/ci.sh`.

## Set up the self-hosted runner

The runner is a GitHub Actions self-hosted runner in a Linux VM on the Mac mini. Colima runs
the VM in the profile `ci`, apart from the default profile. Do these steps on the Mac mini.

1. VM: use Colima 0.10.0 or later. An earlier Colima reads `--mount none` as a directory with
   the name `none`. Start the profile with 4 vCPU, 8 GB of memory and 100 GB of disk:
   `colima start ci --cpus 4 --memory 8 --disk 100 --mount none`. The VM is Linux on arm64 and
   has Docker. The job uses this Docker for the Postgres service. The VM mounts no directory of
   the Mac: a job of a PR must not get to the files of the Mac, for example `~/.ssh`, `~/.aws` or
   the `.env` files. By default, Colima mounts the home directory of the Mac in the VM, with write
   access.
2. Runner: on GitHub, open Settings > Actions > Runners > New self-hosted runner, and pick
   Linux and ARM64. In the VM (`colima ssh -p ci`), download the runner and run `config.sh`
   with the URL of `buzdyk/watchtower` and the token from that page. Keep the default labels
   `self-hosted`, `Linux` and `ARM64`. Then install the runner as a service and start it:
   `sudo ./svc.sh install` and `sudo ./svc.sh start`. The service starts when the VM starts.
   The VM image is a minimal Ubuntu image without the apt package lists. In the VM, get the
   lists, then install the tools that the job uses:
   `sudo apt-get update && sudo apt-get install -y make git python3`. `pnpm test` runs
   `test/make.sh`, which calls `make` and `python3`, and the shell tests call `git`.
3. Login: add a LaunchAgent in `~/Library/LaunchAgents` that runs Colima at login. Set
   `ProgramArguments` to the array `/opt/homebrew/bin/colima`, `start`, `ci` and `RunAtLoad` to
   `true`. launchd gives an agent the PATH `/usr/bin:/bin:/usr/sbin:/sbin`, and Colima finds
   `limactl` through the PATH. Thus, set `EnvironmentVariables` with the PATH
   `/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`. Load the agent with
   `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<name>.plist`.
   A LaunchAgent runs only after the user logs in. Turn on automatic login for the user (System
   Settings > Users & Groups). FileVault turns automatic login off. Without automatic login,
   the profile and the runner start only at the next login. With automatic login, after a
   restart of the Mac mini, the user logs in, the profile starts, then the runner service starts
   in the VM.
4. Switch: set the repo variable `CI_RUNNER=self-hosted` (Settings > Secrets and variables >
   Actions > Variables). Keep workflows of fork PRs off: in Settings > Actions > General, under
   "Fork pull request workflows in private repositories", do not select "Run workflows from fork
   pull requests". The job of a PR runs the code of the PR in the VM.
5. Check: open a PR, or re-run the check of a PR. The job log shows the name of the runner in
   the VM. Settings > Actions > Runners shows the runner as active while the job runs.

### How the runner gets a job

The runner opens an outbound HTTPS connection to GitHub and waits on it (a long poll). GitHub
needs no inbound connection to the Mac mini, so no port is open and no public address is
necessary.

GitHub sends the job to an idle runner that has all the labels of `runs-on`. GitHub ignores the
case of labels, so `linux` and `arm64` match the labels `Linux` and `ARM64` of the runner.

One runner does one job at a time. A second job stays in the queue until the first job ends.
The job ends after 30 minutes (`timeout-minutes`), so a job that hangs does not hold the runner.

The VM keeps its state between jobs: the work directory, the Docker images and the caches stay.
A job must not depend on files that a previous job left. The workflow does a new checkout for
each job, and the tests make a database of their own.

A job can also change the VM for the jobs after it. A job can use Docker in the VM, so it has
root access there: it can change the pnpm store, the tool cache, the Docker images or the
runner. The jobs of `main` then run on the changed VM. We accept this risk: the repo is private,
fork PRs do not run workflows (step 4), and only trusted authors and the agents open PRs. The
warm VM, with its Docker images and its pnpm store, is a goal of the runner, so the runner is not
ephemeral. If you think that a job changed the VM, reset it: run `colima delete --profile ci`,
remove the old runner in Settings > Actions > Runners, then do the setup again from step 1.

### Fall back from the self-hosted runner

If the Mac mini, the VM or the runner is down, a job with `CI_RUNNER=self-hosted` stays in the
queue and the check stays pending. After 24 hours in the queue, GitHub ends the job and the
check fails. Settings > Actions > Runners shows the runner as offline.

Delete the repo variable `CI_RUNNER`, or set it to `github` or `runs-on`. A change of the
variable does not move a job that is in the queue: do the fallback, then cancel the run and
re-run it. When the runner is active again, set `CI_RUNNER=self-hosted` to go back to it.
