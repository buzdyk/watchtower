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

## Set up the self-hosted runner

The self-hosted runner is a GitHub Actions runner in a Linux VM on the Mac mini (WT-523). The VM
is the Colima profile `ci`. It has 4 vCPU, 8 GB of memory and 100 GB of disk. The runner is a
systemd service in the VM, with the labels `self-hosted`, `linux`, `arm64`. The VM has no
mounts: a CI job cannot read or write the files of the Mac.

Two scripts do the setup. Run them on the Mac mini, not in the devcontainer. They need
`colima` (`brew install colima`).

1. Get a registration token. Open Settings > Actions > Runners > New self-hosted runner, and
   select Linux and ARM64. The token is in the `config.sh` command. It is valid for one hour.
2. Run `scripts/ci-runner/setup <registration-token>`.
3. Check: the runner is Idle on Settings > Actions > Runners.

The script does each step only when its result is not there. Each step prints a line that
starts with `ok` (no change) or `do` (a change). A second run changes nothing. A VM with a local
registration (the file `.runner`) needs no token: `scripts/ci-runner/setup` with no argument
starts the profile and makes sure that the service runs. When the VM is lost, run the script
again with a new token. `config.sh --replace` replaces the old registration with the same name.
The resources are variables at the start of the script.

To remove the runner, get a removal token: on Settings > Actions > Runners, open the runner and
select Remove. Run `scripts/ci-runner/remove <removal-token>`. It starts the profile when it
does not run, stops the service, removes the registration and the LaunchAgent, and deletes the
profile `ci` with its container data. When no profile exists, the script cannot remove the
registration: a line that starts with `you` tells you to remove the runner on the page by hand.

### The manual steps

The script does these steps. Use them as a reference, or when the script fails.

1. Start the profile with no mounts:
   `colima start --profile ci --arch aarch64 --cpu 4 --memory 8 --disk 100 --mount none`.
2. Write `~/Library/LaunchAgents/com.buzdyk.watchtower.colima-ci.plist`. At login
   (`RunAtLoad`), it runs the `colima start` command of step 1, with the same flags: when the VM
   is lost, the profile comes back with these resources and no mounts. Its `PATH` has the dir of
   `colima`.
   Load it: `launchctl bootstrap gui/$(id -u) <plist>`.
3. In the VM (`colima ssh --profile ci`), make the dir of the runner:
   `sudo install -d -o $USER /opt/actions-runner`. Download the runner for `linux-arm64` to it.
   Check its SHA-256 with the value on the release page. Run `sudo ./bin/installdependencies.sh`.
4. Register the runner: `./config.sh --unattended --replace --url
   https://github.com/buzdyk/watchtower --token <token> --labels self-hosted,linux,arm64
   --name <name>`.
5. Add the VM user to the group `docker`: `sudo usermod -aG docker $USER`.
6. Install and start the service: `sudo ./svc.sh install $USER`, then `sudo ./svc.sh start`.
7. Install a weekly systemd timer that runs `docker system prune -af --filter until=168h`. The
   script writes `/etc/systemd/system/docker-prune.service` and `docker-prune.timer`. Then run
   `sudo systemctl daemon-reload && sudo systemctl enable --now docker-prune.timer`.
