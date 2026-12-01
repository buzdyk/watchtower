import type { Check, Team } from "@watchtower/contract";
import { isWatchTowerTeam } from "./team.ts";

// The lines of a check run: it does the release checks of a live release, and only reads (ADR 0024). With the test
// tools, it also writes to the test PR (ADR 0027).
const CHECK_RUN_LINE = "This is a check run. It does the release checks of a release that is live, and it only reads.";
const CHECK_RUN_TEST_LINE =
  "This is a check run. It does the release checks of a release that is live. It reads, and it writes only through the test tools.";
// A check run of a project: its release is the SHA of main in the repo. It has no live stack and no test tools (ADR 0033).
const CHECK_RUN_PROJECT_LINE = "This is a check run. It does the release checks of a release of main in the repo, and it only reads.";

// The first line of a check run. testTools: the run has the test tools. project: the run is of a team other than WT.
export function checkRunLine(testTools: boolean, project: boolean): string {
  return project ? CHECK_RUN_PROJECT_LINE : testTools ? CHECK_RUN_TEST_LINE : CHECK_RUN_LINE;
}

// testTools: the run has the test tools. A write that they cover is then not a reason for needs-user. project: the run
// is of a project, with no live stack: a check that needs the host is a reason for needs-user.
export function checkRunLines(testTools: boolean, project: boolean): string[] {
  const write = project
    ? "a write, or the host: a rebuild, a browser or a login"
    : testTools
      ? "a write that the test tools do not cover, or a browser"
      : "a write or a browser";
  return [
    project
      ? "You have Read, Glob and Grep on the primary checkout of the runner, live_get for a GET on the Watch Tower api, and the Linear read tools. You have no Bash, Edit, Write or Agent, and no GitHub token. The release puts nothing on a live stack."
      : "You have Read, Glob and Grep on the primary checkout of the runner, live_get for a GET on the live Watch Tower api, and the Linear read tools. You have no Bash, Edit, Write or Agent, and no GitHub token. Do not try to change the live stack.",
    `Call record_check_result once for each check: passed when what you saw shows that it passed, failed when it does not, and needs-user when only the user can do the check, for example because it needs ${write}. The body says what you saw. For needs-user, the body gives the steps of the user. When the action of the user has a page, give its URL in url and a short label in urlLabel.`,
    "A failed check becomes an extraction and a needs-user check becomes an ask, with the check and the PR. Do not also call record_extraction or record_ask for them.",
  ];
}

// A check of a check run, with the PR of its watch.
export type CheckOfRun = Pick<Check, "id" | "title" | "body"> & { prUrl: string | null };

// The first message of a check run of the team: the release and each of its checks (ADR 0024). The release of a team
// other than WT is the SHA of main in its repo. No live stack runs it (ADR 0033).
export function checkPrompt(sha: string | null, checks: CheckOfRun[], team: Team = "WT"): string {
  const release = `Do the release checks of release ${sha ?? "with an unknown sha"}.`;
  return [
    ...(isWatchTowerTeam(team)
      ? [
          `${release} The live stack runs this sha. The primary checkout of the runner can be behind this sha: get the live facts with live_get.`,
          "Do each check on the live stack, then call record_check_result for it with its check ID.",
        ]
      : [
          `${release} This sha is the SHA of main in the repo, not a deploy: no live stack runs it. The primary checkout of the runner can be behind this sha.`,
          "Do each check with a read of the repo, then call record_check_result for it with its check ID. A check that needs the host, for example a rebuild, a browser or a login, ends needs-user, with the steps of the user in the body.",
        ]),
    ...checks.flatMap((c) => ["", `## ${c.title}`, "", `Check ID: ${c.id}`, `PR: ${c.prUrl ?? "none"}`, "", c.body.trim()]),
  ].join("\n");
}
