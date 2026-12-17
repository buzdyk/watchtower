import { describe, expect, it } from "vitest";
import { PROJECT_RELEASE_STEPS } from "../src/ops-project-release.ts";
import { answerPrompt, answersPrompt, checkPrompt, checkSystemAppend, handoffPrompt, issuePrompt, mergePrompt, OPS_RESTART_PROMPT, opsPrompt, opsRestartPrompt, opsSystemPrompt, prNumber, resolverPrompt, resumePrompt, skillPrompt, systemAppend, chatPrompt, chatReplyPrompt } from "../src/prompts.ts";
import { TEAM_AGENTS_HEADING, teamAgentsLines } from "../src/team-agents.ts";
import { fakeClient, HANDOFF_CONFIG, issue, question, review, verdictOf, wakeup } from "./fakes.ts";

describe("record_extraction in the prompts", () => {
  it("tells each run to call record_extraction for work that has no ticket", () => {
    for (const append of [systemAppend(false, true), systemAppend(true, true), systemAppend(false, false)]) {
      expect(append).toMatch(/^When you find work that has no ticket, call record_extraction for each piece\./m);
    }
  });

  it("tells the dev run to record work outside the spec, not to build it", () => {
    expect(issuePrompt("dev", issue())).toMatch(
      /^4\. Make the change\. Add tests for it\. Do not build work outside the spec: call record_extraction for each piece of it\.$/m,
    );
  });

  it("tells the dev run to install missing dependencies with make install, not pnpm install", () => {
    const prompt = issuePrompt("dev", issue());
    expect(prompt).toMatch(/^3\. .*If they are missing, run `make install` in the worktree root\.$/m);
    expect(prompt).not.toContain("pnpm install");
  });

  it("names no make install for a target repo that has no install target", () => {
    const prompt = issuePrompt("dev", issue(), { install: false });
    expect(prompt).toMatch(/^3\. `make worktree` made this worktree\. The repo has no `make install`: if the dependencies are missing, install them as the docs of the repo say\.$/m);
    expect(prompt).not.toContain("run `make install`");
  });

  it("tells each run to file the issue of a skill as an extraction, not in Linear", () => {
    for (const append of [systemAppend(false, true), systemAppend(true, true), systemAppend(false, false)]) {
      expect(append).toMatch(/^When a skill says "file an issue", call record_extraction\. Do not create a Linear issue\.$/m);
    }
  });

  it("tells each run to write the work in its reply when record_extraction fails", () => {
    for (const append of [systemAppend(false, true), systemAppend(true, true), systemAppend(false, false)]) {
      expect(append).toMatch(/^If record_extraction fails, write the work in your reply\.$/m);
    }
  });

  it("tells the dev run to record each finding that it leaves open, not only in the PR body", () => {
    const prompt = issuePrompt("dev", issue());
    expect(prompt).toMatch(
      /^7\. Call open_pr .*\n {3}A finding of a grill or a review that you do not fix is an extraction: call record_extraction for it\. Do not put it only in the PR body\.$/m,
    );
  });

  it("tells the dev run to deliver a document task with save_issue_document and no open_pr", () => {
    expect(issuePrompt("dev", issue())).toMatch(
      /^When the issue asks for a document and no change to the repo, call save_issue_document .*do not call open_pr\. .*Commit nothing, and leave no uncommitted changes: a branch with work needs a PR\. The run ends done, and the issue moves to In Review\.$/m,
    );
    expect(issuePrompt("scoping", issue())).not.toContain("save_issue_document");
  });

  it("tells the dev run that it has no GitHub token, that the runner fetches origin before each turn, and that the fetch can fail", () => {
    expect(issuePrompt("dev", issue())).toMatch(
      /^ {3}You have no GitHub token, so git fetch fails: do not run it\. The runner fetches origin before each of your turns\. When that fetch fails, the refs of origin stay as they are\.$/m,
    );
  });

  it("tells a chat to record work with no ticket, and to create a Linear issue only when the person asks", () => {
    const append = systemAppend(true, false, undefined, true);
    expect(append).toMatch(/^When you find work that has no ticket, call record_extraction for each piece\./m);
    expect(append).toMatch(/^When a skill says "file an issue", call record_extraction\. Create a Linear issue only when the person asks for it\.$/m);
    expect(append).not.toContain("Do not create a Linear issue.");
  });
});

describe("the paths of a spec in the scoping prompt", () => {
  it("asks for a Paths: line in the Scope section of the template, before the Out: line", () => {
    const prompt = issuePrompt("scoping", issue());
    const scope = prompt.slice(prompt.indexOf("## Scope"), prompt.indexOf("## Done when"));
    expect(scope).toMatch(/^Then a line that starts with "Paths:": the files and the directories \(with a trailing \/\) that the change rewrites in large parts, for example docs, routes and their tests/m);
    expect(scope).toContain("Do not list a shared file where the change only adds an entry, for example a file in packages/contract/src/schemas/.");
    expect(scope).toContain("Do not put an ADR in the Scope or in the Paths: line, unless the change alters the rule that the ADR states.");
    expect(scope.indexOf('"Paths:"')).toBeLessThan(scope.indexOf('"Out:"'));
  });

  it("tells step 6 to put blockedBy between children whose paths overlap, in the order of the work", () => {
    expect(issuePrompt("scoping", issue())).toMatch(
      /^6\. .*When the Paths: lines of two children overlap, give the later child in the order of the work a blockedBy on the earlier one, so that they run one after another\. Two paths overlap when they are the same file, or when one is a file in the directory of the other\./m,
    );
  });
});

// A run in a watch without an issue has ask_question and record_decision too.
describe("decisions in the prompts", () => {
  const decide = (append: string) => append.split("\n").filter((line) => /ask_question|record_decision/.test(line));

  it("gives a run in a watch without an issue the same decide lines as a run on an issue", () => {
    expect(decide(systemAppend(true, true))).toHaveLength(5);
    expect(decide(systemAppend(true, false))).toEqual(decide(systemAppend(true, true)));
    expect(decide(systemAppend(false, false))).toEqual(decide(systemAppend(false, true)));
  });

  it("does not tell a run in a watch without an issue to write the decisions in its reply", () => {
    for (const append of [systemAppend(true, false), systemAppend(false, false)]) {
      expect(append).not.toContain("This watch has no Linear issue");
      expect(append).not.toContain("in your reply, with options");
    }
  });
});

describe("record_ask in the prompts", () => {
  const appends = [
    systemAppend(false, true),
    systemAppend(false, false),
    systemAppend(true, true),
    systemAppend(true, false),
    systemAppend(true, true, { pr: 12 }),
    systemAppend(true, true, { pr: 12, merge: true }),
  ];

  it("tells each run to call record_ask for an action that only the user can do while the run goes on, with the URL of its page", () => {
    for (const append of appends) {
      expect(append).toMatch(
        /^When an action that only the user can do comes up, and the run can go on without it, call record_ask with a short title and the steps\. For example: merge a PR, set a token, log in to a service, or check a proof by hand\. When the action has a page \(a PR, a Linear issue or document, a GitHub release, a page of the web app\), give its URL in url and a short label in urlLabel\. Do not only write it in a message\.$/m,
      );
    }
  });

  it("tells each run to call ask_question, not record_ask, when the run cannot go on without the user", () => {
    for (const append of appends) {
      expect(append).toMatch(/^When the run cannot go on without a decision or an action of the user, call ask_question, not record_ask\.$/m);
    }
  });

  it("tells each run to write the action in the reply when record_ask fails", () => {
    for (const append of appends) {
      expect(append).toMatch(/^If record_ask fails, write the action and its steps in your reply\.$/m);
    }
  });

  it("keeps ENOSPC on ask_question", () => {
    for (const append of appends) {
      const enospc = append.split("\n").find((line) => line.startsWith("On ENOSPC"));
      expect(enospc).toContain("call ask_question with its output");
      expect(enospc).not.toContain("record_ask");
    }
  });
});

describe("record_check_result in the prompts", () => {
  it("tells a check run to give the URL of the page of the action of a needs-user result", () => {
    for (const append of [checkSystemAppend(false, null, null, null, false), checkSystemAppend(true, 12, null, null, false)]) {
      expect(append).toContain(
        "For needs-user, the body gives the steps of the user. When the action of the user has a page, give its URL in url and a short label in urlLabel.",
      );
    }
  });
});

// The primary checkout of a project can stay behind the release: the prompt gives its HEAD commit and the rule.
describe("the HEAD commit of the checkout in the prompt of a check run", () => {
  const release = "a".repeat(40);
  const behind = "b".repeat(40);
  it.each<[string, string | null, string]>([
    ["HEAD at the release", release, "The HEAD commit of the primary checkout of the runner is this sha."],
    ["HEAD behind the release", behind, `The HEAD commit of the primary checkout of the runner is ${behind}, not this sha. A check that depends on code newer than ${behind} ends needs-user, with the steps of the user in the body.`],
    ["no HEAD", null, "The runner cannot read the HEAD commit of the primary checkout. Take it as behind this sha. A check that depends on code newer than HEAD ends needs-user"],
  ])("gives a check run of a project the line of %s", (_case, head, line) => {
    expect(checkPrompt(release, [], "NS", head)).toContain(line);
  });

  it("gives a check run of a project with HEAD at the release no rule of newer code", () => {
    expect(checkPrompt(release, [], "NS", release)).not.toContain("newer than");
  });

  it("gives a check run of WT no HEAD line", () => {
    expect(checkPrompt(release, [], "WT", behind)).not.toMatch(/HEAD commit|newer than/);
  });
});

// No team gets the line of record_ask for a check that needs main.
describe("record_check in the prompts", () => {
  it.each([
    ["dev", systemAppend(true, true)],
    ["handoff", systemAppend(true, true, { pr: 42 })],
    ["answer", systemAppend(true, true, { pr: 42, answer: true })],
  ])("tells a %s run to call record_check, not record_ask, for a check that needs main", (_kind, append) => {
    expect(append).toContain("When a check can be done only after the change is on main and live, call record_check");
    expect(append).toContain("Do not call record_ask for it");
    expect(append).not.toContain("live, call record_ask");
  });

  it("gives a check run of a project no test tools and no live stack, also with a test PR or its error", () => {
    for (const append of [checkSystemAppend(true, null, null, null, true), checkSystemAppend(true, 7, null, null, true), checkSystemAppend(true, { error: "no PR" }, null, null, true)]) {
      expect(append).toContain("This is a check run. It does the release checks of a release of main in the repo, and it only reads.");
      expect(append).toContain("for example because it needs a write, or the host: a rebuild, a browser or a login.");
      expect(append).not.toMatch(/test tools|test PR|live stack runs|live Watch Tower api/);
    }
  });
});

describe("suggest_issues in the prompts", () => {
  it("tells only a chat to send the issues with suggest_issues, and not in prose", () => {
    const line =
      /^When the user asks which issues to pick up, read Linear, then call suggest_issues with the issues that fit\. Do not also list the same issues in prose\.$/m;
    expect(systemAppend(true, false, undefined, true)).toMatch(line);
    // A run of an ops or a check watch has no issue, and no suggest_issues (ADR 0038).
    expect(systemAppend(true, false)).not.toContain("suggest_issues");
    expect(systemAppend(true, true)).not.toContain("suggest_issues");
  });

  // The agent reads Linear for the list. A run without the Linear tools has no suggest_issues.
  it("does not tell a run without the Linear tools about suggest_issues", () => {
    expect(systemAppend(false, false, undefined, true)).not.toContain("suggest_issues");
    expect(systemAppend(false, false)).not.toContain("suggest_issues");
    expect(systemAppend(false, true)).not.toContain("suggest_issues");
  });

  it("tells the agent to list the issues in its reply when suggest_issues fails", () => {
    expect(systemAppend(true, false, undefined, true)).toMatch(/^If suggest_issues fails, list the issues in your reply\.$/m);
  });
});

describe("handoff prompts", () => {
  it("start the run with the steps of its shape on the PR, not with /handoff-pr (ADR 0031)", () => {
    const prompt = handoffPrompt(prNumber("https://github.com/buzdyk/watchtower/pull/42"), { proof: "shots", review: "full", maxRounds: 2 }, HANDOFF_CONFIG);
    expect(prompt).toMatch(/^Handoff of PR #42\. Proof: shots\. Review: full\. Cap: 2\./);
    expect(prompt).not.toContain("/handoff-pr");
    expect(prompt).not.toContain("{{pr}}");
    expect(() => prNumber("https://github.com/buzdyk/watchtower")).toThrow("is not the URL of a GitHub PR");
  });

  it("tell a handoff run with a shape to follow the steps of its first message", () => {
    expect(systemAppend(true, true, { pr: 42, shape: { proof: "shots", review: "full" } })).toContain(
      "This is a handoff run on PR #42. Follow the steps in your first message, in order. They replace /wt:handoff-pr in this run.",
    );
  });

  it("keep the handoff lines of /handoff-pr for a run with no shape (ADR 0031)", () => {
    for (const append of [systemAppend(true, true, { pr: 42 }), systemAppend(true, true, { pr: 42, shape: null })]) {
      expect(append).toContain(
        "This is a handoff run on PR #42. You and each subagent write to GitHub and Linear only through the runner tools: push_branch, update_pr, upload_proof and save_issue_document.",
      );
      expect(append).not.toContain("Follow the steps in your first message");
      expect(append).toContain("close_review, as /wt:handoff-pr says.");
    }
  });

  it("add the handoff lines only to a handoff run", () => {
    expect(systemAppend(true, true, { pr: 42 })).toContain("push_branch, update_pr, upload_proof and save_issue_document");
    expect(systemAppend(true, true, { pr: 42 })).toContain("QUESTIONS — PR #42 <step>");
    expect(systemAppend(true, true, { pr: 42 })).toContain(
      "After the answer, start a new subagent for that step. Give it the report of the earlier subagent and the answers.",
    );
    expect(systemAppend(true, true, { pr: 42 })).toContain("Call ask_question only when no subagent still runs.");
    expect(systemAppend(true, true, { pr: 42 })).not.toContain("send the answers back");
    expect(systemAppend(true, true)).not.toContain("push_branch");
  });

  it("tell a handoff run when to call hand_back, and that the round stays open (WT-193)", () => {
    const append = systemAppend(true, true, { pr: 42 });
    expect(append).toContain(
      "Call hand_back only when the spec does not cover the work of the PR (reason underscoped), or when the fixes of the grill are too much for one PR (reason too-big).",
    );
    expect(append).toContain("Do not close the round: it stays open.");
    expect(append).not.toContain("This run has no hand_back");
    expect(systemAppend(true, true, { pr: 42, merge: true })).toContain("This run has no hand_back");
    expect(systemAppend(true, true, { pr: 42, merge: true })).not.toContain("Call hand_back only");
  });

  it("tell only a handoff run that it writes a review round, with the review and verdict tools", () => {
    const line =
      /^This run is the author and the reviewer of a review round of the PR\. You and each subagent write the round with open_review, post_finding, answer_finding, resolve_finding and close_review, as the steps say\. Different agents hold the two seats\.$/m;
    expect(systemAppend(true, true, { pr: 42, shape: { proof: "output", review: "light" } })).toMatch(line);
    expect(systemAppend(true, true, { pr: 42, merge: true })).not.toMatch(line);
    expect(systemAppend(true, true)).not.toMatch(line);
  });

  it("tell a skim handoff run that the main agent holds the two seats and starts no subagent (WT-825)", () => {
    const append = systemAppend(true, true, { pr: 42, shape: { proof: "output", review: "skim" } });
    expect(append).toMatch(
      /^This run is the author and the reviewer of a review round of the PR\. You write the round with open_review, post_finding, answer_finding, resolve_finding and close_review, as the steps say\. You, the main agent, hold the two seats, and start no subagent\.$/m,
    );
    expect(append).not.toContain("Different agents hold the two seats.");
    expect(systemAppend(true, true, { pr: 42, shape: { proof: "output", review: "light" } })).toContain("Different agents hold the two seats.");
    expect(systemAppend(true, true, { pr: 42, shape: { proof: "output", review: "full" } })).toContain("Different agents hold the two seats.");
    expect(systemAppend(true, true, { pr: 42 })).toContain("Different agents hold the two seats.");
  });

  it("give a skim handoff run main-agent lines in place of each subagent line (WT-825)", () => {
    const skim = systemAppend(true, true, { pr: 42, shape: { proof: "output", review: "skim" } }, false, false, "/b/x");
    expect(skim).not.toMatch(/each subagent|start a new subagent|no subagent still runs|Tell each subagent/);
    expect(skim).toContain("This is a handoff run on PR #42. Follow the steps in your first message, in order.");
    expect(skim).toContain("You write to GitHub and Linear only through the runner tools: push_branch, update_pr, upload_proof and save_issue_document.");
    expect(skim).toMatch(/^Only you, the main agent, ask the user, with ask_question\.$/m);
    expect(skim).toMatch(/^After the answer, go on with that step yourself\.$/m);
    expect(skim).toMatch(/^On ENOSPC \("no space left on device"\), stop the step\..* call ask_question with its output\./m);
    expect(skim).toMatch(/^Call hand_back only when .* Say what is missing in gap\.$/m);
    const others = {
      light: systemAppend(true, true, { pr: 42, shape: { proof: "output", review: "light" } }, false, false, "/b/x"),
      full: systemAppend(true, true, { pr: 42, shape: { proof: "shots", review: "full" } }, false, false, "/b/x"),
      "no shape": systemAppend(true, true, { pr: 42 }, false, false, "/b/x"),
    };
    for (const [kind, append] of Object.entries(others)) {
      expect(append, kind).toContain("You and each subagent write to GitHub and Linear only through the runner tools");
      expect(append, kind).toContain("A subagent cannot ask: tell each subagent to stop with `QUESTIONS — PR #42 <step>` and its questions.");
      expect(append, kind).toContain("Tell each subagent that builds, installs, tests or starts the stack: on ENOSPC");
      expect(append, kind).toContain("Tell each subagent that runs a skill");
      expect(append, kind).toContain("Call ask_question only when no subagent still runs.");
      expect(append, kind).toContain("After the answer, start a new subagent for that step. Give it the report of the earlier subagent and the answers.");
      expect(append, kind).toContain("Call it only when no subagent still runs.");
      expect(append, kind).not.toContain("go on with that step yourself");
    }
  });
});

describe("answer prompts", () => {
  const append = systemAppend(true, true, { pr: 42, answer: true });

  it("start the run with /wt:answer-pr of the bundle and the PR number", () => {
    expect(answerPrompt(prNumber("https://github.com/buzdyk/watchtower/pull/42"))).toBe("/wt:answer-pr 42");
  });

  it("end §6 at save_replies, and leave the send to the user on the watch", () => {
    expect(append).toContain("This is an answer run on PR #42.");
    expect(append).toContain("§6 of /wt:answer-pr ends at save_replies");
    expect(append).toContain("The user reads, edits and sends the replies from the watch");
    expect(append).toContain("This run does not push and does not post.");
  });

  it("take each threadId from the JSON of scripts/open-threads: its default output has no thread IDs", () => {
    expect(append).toContain("Take each threadId from `scripts/open-threads 42 --json`.");
  });

  it("file a thread with record_extraction, and name the title of the extraction in the reply", () => {
    expect(append).toContain(
      "A thread triaged File gets record_extraction. Its reply names the title of the extraction and says that the user files it from the watch.",
    );
  });

  it("keep ask_question and save_replies to the main agent, with no hand_back", () => {
    expect(append).toContain("Only you, the main agent, ask the user with ask_question and call save_replies.");
    expect(append).toContain("QUESTIONS — PR #42 <step>");
    expect(append).toContain("This run has no hand_back, and the issue keeps its status.");
  });

  it("name none of the runner tools of a handoff or a merge run", () => {
    expect(append).not.toMatch(/push_branch|update_pr|upload_proof|save_issue_document/);
    expect(systemAppend(true, true, { pr: 42 })).not.toContain("save_replies");
    expect(systemAppend(true, true, { pr: 42, merge: true })).not.toContain("save_replies");
  });
});

// The plugin directory of the turn holds the skills, the bindings and the scripts (ADR 0034).
describe("bundle lines", () => {
  const dir = "/tmp/watchtower-bundles/abc/run1-t1";

  it("name the plugin directory in the system prompt of each session, and say how its paths and skill names read", () => {
    const line = `The skills, the bindings and the scripts of this run are in the plugin directory ${dir}. In the files of that directory and in the steps of your first message, the paths docs/skills/, docs/agents/ and scripts/ are relative to that directory, not to the checkout, and /<name> is /wt:<name>. A file that is not in that directory, for example scripts/install-deps or scripts/mode-repro, is in the checkout.`;
    const sessions = [
      systemAppend(true, true, undefined, false, false, dir),
      systemAppend(true, true, { pr: 42 }, false, false, dir),
      systemAppend(true, true, { pr: 42, answer: true }, false, false, dir),
      systemAppend(true, true, { pr: 42, merge: true }, false, false, dir),
      systemAppend(true, true, undefined, false, true, dir),
      systemAppend(true, false, undefined, true, true, dir),
      checkSystemAppend(true, null, dir, null, false),
      checkSystemAppend(true, 7, dir, null, false),
    ];
    for (const append of sessions) expect(append.split("\n").filter((l) => l === line)).toHaveLength(1);
    expect(systemAppend(true, true)).not.toContain("plugin directory");
  });

  it("give the binding of the runner tools and open-threads with the full path in the plugin directory", () => {
    const handoff = systemAppend(true, true, { pr: 42 }, false, false, dir);
    const answer = systemAppend(true, true, { pr: 42, answer: true }, false, false, dir);
    expect(handoff).toContain(`${dir}/docs/agents/runner-tools.md maps each write of the skills to its runner tool.`);
    expect(answer).toContain(`${dir}/docs/agents/runner-tools.md maps each write of the skills to its runner tool.`);
    expect(answer).toContain(`Take each threadId from \`${dir}/scripts/open-threads 42 --json\`.`);
    // Each other line gives a binding or a script with its full path.
    for (const append of [handoff, answer]) {
      const lines = append.split("\n").filter((l) => !l.includes("plugin directory"));
      expect(lines.filter((l) => /(^|[\s`])(docs\/agents|scripts)\//.test(l))).toEqual([]);
    }
  });

  it("tell the main agent of a handoff and an answer run to give the plugin directory to each subagent that runs a skill", () => {
    const line =
      "Tell each subagent that runs a skill: the skills, the bindings and the scripts of this run are in the plugin directory /b/x. In the files of that directory, the paths docs/skills/, docs/agents/ and scripts/ are relative to that directory, not to the checkout, and /<name> is /wt:<name>. A file that is not in that directory is in the checkout.";
    const runs: Parameters<typeof systemAppend>[2][] = [{ pr: 42, shape: { proof: "shots", review: "full" } }, { pr: 42 }, { pr: 42, answer: true }];
    for (const run of runs) {
      expect(systemAppend(true, true, run, false, false, "/b/x").split("\n").filter((l) => l === line)).toHaveLength(1);
      expect(systemAppend(true, true, run, false, false, null)).not.toContain("Tell each subagent that runs a skill");
    }
  });

  it("give a chat message /<name> of a skill of the bundle the name of the plugin, and keep other messages", () => {
    const skills = ["adr", "grill-pr"];
    expect(skillPrompt("/adr", skills)).toBe("/wt:adr");
    expect(skillPrompt("/grill-pr 42 and more", skills)).toBe("/wt:grill-pr 42 and more");
    expect(skillPrompt("/adr\nwith a second line", skills)).toBe("/wt:adr\nwith a second line");
    // A repo skill or a command that is not in the bundle, a name with the plugin, and a message that is not a command.
    expect(skillPrompt("/other x", skills)).toBe("/other x");
    expect(skillPrompt("/adrs", skills)).toBe("/adrs");
    expect(skillPrompt("/wt:adr", skills)).toBe("/wt:adr");
    expect(skillPrompt("Run /adr please", skills)).toBe("Run /adr please");
    expect(skillPrompt(" /adr", skills)).toBe(" /adr");
  });
});

// A full disk stops the step. The agent asks with the output of df and does not reuse files.
describe("ENOSPC in the prompts", () => {
  const line =
    /^On ENOSPC \("no space left on device"\), stop the step\. Do not copy files from other runs, worktrees or \/tmp\. Run `df -h \/var\/lib\/docker \/` and call ask_question with its output\. After the answer, do the step again from the start\.$/m;
  const runs = {
    scoping: systemAppend(true, true),
    dev: systemAppend(true, true),
    "dev without Linear": systemAppend(false, true),
    "watch without an issue": systemAppend(true, false),
    handoff: systemAppend(true, true, { pr: 42 }),
    merge: systemAppend(true, true, { pr: 42, merge: true }),
    answer: systemAppend(true, true, { pr: 42, answer: true }),
  };

  it.each(Object.entries(runs))("gives the ENOSPC line to a %s run", (_kind, append) => {
    expect(append).toMatch(line);
  });

  // A chat has no ask_question (ADR 0038), and it only reads.
  it("gives no ENOSPC line to a chat run", () => {
    expect(systemAppend(true, false, undefined, true)).not.toMatch(line);
  });

  it("gives the subagent form only to a handoff and an answer run", () => {
    const subagent =
      /^Tell each subagent that builds, installs, tests or starts the stack: on ENOSPC, stop with `QUESTIONS — PR #42 <step>` and put the output of `df -h \/var\/lib\/docker \/` in its report\. Do not copy files from other runs, worktrees or \/tmp\.$/m;
    expect(runs.handoff).toMatch(subagent);
    expect(runs.answer).toMatch(subagent);
    for (const [kind, append] of Object.entries(runs)) {
      if (kind !== "handoff" && kind !== "answer") expect(append).not.toContain("Tell each subagent that builds, installs, tests or starts the stack");
    }
  });
});

describe("merge prompts", () => {
  it("merge origin/<base> into the branch of the PR, and push it with push_branch", () => {
    const prompt = mergePrompt(42, "main");
    expect(prompt).toContain("Merge origin/main into the branch of PR #42.");
    expect(prompt).toContain("`git merge origin/main`");
    expect(prompt).toContain("When it is already up to date, say so and stop. Do not push.");
    expect(prompt).toContain("call push_branch");
  });

  it("say that the agent has no token for git fetch, and that the runner fetches before each turn (WT-587)", () => {
    const prompt = mergePrompt(42, "main");
    const fetch = prompt.indexOf(
      "You have no GitHub token, so git fetch fails: do not run it. The runner fetches origin before each of your turns.",
    );
    expect(fetch).toBeGreaterThan(-1);
    expect(fetch).toBeLessThan(prompt.indexOf("1. Run `make down` in the worktree."));
  });

  it("stop the stack of the worktree with make down before the merge", () => {
    const prompt = mergePrompt(42, "main");
    const down = prompt.indexOf("1. Run `make down` in the worktree.");
    const merge = prompt.indexOf("2. Run `git merge origin/main`.");
    expect(down).toBeGreaterThan(-1);
    expect(merge).toBeGreaterThan(down);
  });

  it("make no claim about what make down does in another repo", () => {
    expect(mergePrompt(42, "main")).not.toContain("It does nothing when the stack is not up.");
  });

  it("check that the tree is clean before the merge", () => {
    const prompt = mergePrompt(42, "main");
    const clean = prompt.indexOf(
      "Check that `git status` shows no changes and no untracked files. When it shows some, call ask_question.",
    );
    expect(clean).toBeGreaterThan(-1);
    expect(clean).toBeLessThan(prompt.indexOf("2. Run `git merge origin/main`."));
  });

  it("reset the tree when a failed merge left no merge to abort", () => {
    const prompt = mergePrompt(42, "main");
    const reset = prompt.indexOf("When git says that there is no merge to abort, run `git reset --hard HEAD`.");
    expect(reset).toBeGreaterThan(prompt.indexOf("run `git merge --abort`."));
    expect(reset).toBeLessThan(prompt.indexOf("3. Resolve each conflict."));
    expect(prompt).toContain("The tree was clean before the merge, so this removes only the changes of the failed try.");
  });

  it("remove the untracked files that a failed merge left, after the abort or the reset", () => {
    const prompt = mergePrompt(42, "main");
    const clean = prompt.indexOf(
      "After the abort or the reset, run `git clean -fd`: a failed merge can leave new files of the base as untracked files.",
    );
    expect(clean).toBeGreaterThan(prompt.indexOf("run `git reset --hard HEAD`."));
    expect(clean).toBeLessThan(prompt.indexOf("then try again."));
  });

  it("remove the old files that a merge with an unlink warning left", () => {
    const prompt = mergePrompt(42, "main");
    const warn = prompt.indexOf(
      "When the merge succeeds but warns `unable to unlink`, the old files stay as untracked files. Run `git clean -fd`, then check that `git status` shows no untracked files. When it shows some, call ask_question.",
    );
    expect(warn).toBeGreaterThan(prompt.indexOf("2. Run `git merge origin/main`."));
    expect(warn).toBeLessThan(prompt.indexOf("3. Resolve each conflict."));
  });

  it("skip make down in a target repo that has no make down", () => {
    const prompt = mergePrompt(42, "main");
    const skip = prompt.indexOf("When the repo has no `make down`, skip it.");
    expect(skip).toBeGreaterThan(prompt.indexOf("1. Run `make down` in the worktree."));
    expect(skip).toBeLessThan(prompt.indexOf("2. Run `git merge origin/main`."));
  });

  it("tell the user what make down stopped and that a runner of the worktree still runs, as make down in a run does not stop it", () => {
    const prompt = mergePrompt(42, "main");
    const reply = prompt.slice(prompt.indexOf("7. Reply with"));
    expect(prompt).not.toContain("and the runner of the worktree when one ran");
    expect(reply).toContain(
      "Say what `make down` stopped: the stack of the worktree. In a run, `make down` does not stop a runner of the worktree: say when one still runs. Or say that the repo has no `make down`.",
    );
  });

  it("send the steps after a merge to docs/migrations.md, not to README.md", () => {
    const prompt = mergePrompt(42, "main");
    expect(prompt).toContain(
      "4. Follow docs/migrations.md of the repo for the steps after a merge of the base",
    );
    expect(prompt).not.toContain("README.md");
  });

  it("abort a merge that fails with an error that is not a conflict, then try again once", () => {
    const prompt = mergePrompt(42, "main");
    expect(prompt).toContain("When the merge fails with an error that is not a conflict, run `git merge --abort`.");
    expect(prompt).toContain("Check that `git status` shows no changes from the failed try, then try again.");
    expect(prompt).toContain("When the error comes back, call ask_question.");
    expect(prompt.indexOf("git merge --abort")).toBeGreaterThan(prompt.indexOf("2. Run `git merge origin/main`."));
    expect(prompt.indexOf("git merge --abort")).toBeLessThan(prompt.indexOf("3. Resolve each conflict."));
  });

  it("run no tests after a clean merge, and the tests of the conflicted packages plus the type check after conflicts (WT-1011)", () => {
    const prompt = mergePrompt(42, "main");
    const step = prompt.slice(prompt.indexOf("5. "), prompt.indexOf("6. "));
    expect(step).toContain("5. Run only the tests of the merge. AGENTS.md of the repo names the commands.");
    expect(step).toContain("After a clean merge with no conflicts, run no tests: the merge check of the runner and CI cover it.");
    expect(step).toContain(
      "After you resolve conflicts, run the tests of each package that has a conflicted file or a file of the fix, plus the type check of the repo.",
    );
    expect(step).toContain("When a conflict is in a shell script or the `Makefile`, also run the shell test of that script.");
    expect(step).toContain("Start each test once in the foreground and wait for its exit.");
    expect(step).not.toContain("Run the checks of the repo.");
  });

  it("name the tests that ran in the reply, or say that a clean merge ran none", () => {
    const prompt = mergePrompt(42, "main");
    expect(prompt.slice(prompt.indexOf("7. Reply with"))).toContain(
      "the tests that ran and their results, or that a clean merge ran no tests",
    );
  });

  it("add the merge lines, not the handoff lines, to a merge run", () => {
    const append = systemAppend(true, true, { pr: 42, merge: true });
    expect(append).toContain("This is a merge run on PR #42.");
    expect(append).toContain("do not rebase");
    expect(append).not.toContain("handoff run");
    expect(append).not.toContain("update_pr");
  });
});

// The full suite takes longer than the limit of the Bash tool: a merge run and a dev run leave it to CI (WT-1011).
describe("the tests of a run", () => {
  it("tells the dev run to run the tests of the touched packages and their direct consumers, plus the type check", () => {
    expect(issuePrompt("dev", issue())).toMatch(
      /^5\. Run the tests of each package that the change touches and of their direct consumers, plus the type check of the repo\. AGENTS\.md of the repo names the commands\. Fix what fails\.$/m,
    );
    expect(issuePrompt("dev", issue())).not.toMatch(/^5\. Run the tests\. Fix what fails\.$/m);
  });

  it("tells no merge run and no dev run to run make test or the full suite", () => {
    for (const prompt of [mergePrompt(42, "main"), issuePrompt("dev", issue()), issuePrompt("dev", issue(), { install: false })]) {
      const lines = prompt.split("\n").filter((line) => /make test|pnpm test|full suite/.test(line));
      expect(lines).toEqual([
        "   Do not run the full suite, for example `make test` or the root `pnpm test`: it is the CI job of the PR. Start each test once in the foreground and wait for its exit.",
      ]);
    }
  });
});

// A chat: a person leads it in the primary checkout of the runner (ADR 0011).
describe("chats in the prompts", () => {
  it("gives the message of the user as it is, so a slash command runs its skill", () => {
    expect(chatPrompt("  /adr Chats in the checkout \n")).toBe("/adr Chats in the checkout");
  });

  it("asks what to do when the run has no message", () => {
    expect(chatPrompt("  ")).toBe("The user started this run with no message. Ask what to do.");
  });

  it("tells a chat that it works on main and is read-only", () => {
    const append = systemAppend(true, false, undefined, true);
    expect(append).toContain("This is a chat in the primary checkout of the runner, on main.");
    expect(append).toContain("The chat is read-only");
    expect(append).not.toMatch(/Commit on main|push main|gh and git/);
    // The person is in the chat: the agent asks in its reply (ADR 0038).
    expect(append).toContain("ask in your reply. You have no ask_question, record_decision or record_ask.");
    expect(append).not.toMatch(/call ask_question|call record_ask|call record_decision|record_check/);
    expect(append).toContain("suggest_issues");
    expect(append).not.toContain("Linear is read-only for you.");
    expect(systemAppend(true, true, undefined, true)).not.toContain("suggest_issues");
  });

  it("gives a chat no issue line", () => {
    expect(systemAppend(true, false, undefined, true)).not.toContain("This watch is on");
  });

  it("tells a chat that the linear server of .mcp.json uses LINEAR_TOKEN of the devcontainer", () => {
    expect(systemAppend(true, false, undefined, true)).toContain("The linear server of .mcp.json uses LINEAR_TOKEN of the devcontainer.");
  });

  it("gives no chat lines to the other runs", () => {
    expect(systemAppend(true, false)).not.toContain("This is a chat");
  });

  it("names the chat in the reply prompt of a chat run, and the watch in the reply prompt of a watch run", () => {
    expect(chatReplyPrompt("Go on.", false, "chat")).toContain("The user wrote in the messages of the chat.");
    expect(chatReplyPrompt("Go on.", false, "chat")).not.toMatch(/watch/);
    expect(chatReplyPrompt("Go on.")).toContain("The user wrote in the messages of the watch.");
  });
});

describe("answer prompts", () => {
  it("keeps the prompt of one answer", () => {
    expect(answersPrompt([question()])).toBe(
      [
        "Your question has an answer. Continue the work.",
        "",
        "Question: SQLite or Postgres?",
        "Chosen option: a (SQLite)",
        "Answer text: Keep it local.",
      ].join("\n"),
    );
  });

  // The runner gives the order of the questions: two questions can have the same time.
  it("gives one block for each answer, in the given order", () => {
    const later = question({
      id: "q2",
      question: "REST or RPC?",
      options: [
        { key: "r", label: "REST", description: null },
        { key: "p", label: "RPC", description: null },
      ],
      answer: { optionKey: "p", text: "", answeredBy: "greg", answeredAt: "2026-10-23T10:00:00.000Z", via: null },
      createdAt: "2026-10-23T10:00:01.000Z",
    });
    expect(answersPrompt([later, question()])).toBe(
      [
        "Your questions have answers. Continue the work.",
        "",
        "Question: REST or RPC?",
        "Chosen option: p (RPC)",
        "",
        "Question: SQLite or Postgres?",
        "Chosen option: a (SQLite)",
        "Answer text: Keep it local.",
      ].join("\n"),
    );
  });

  it("tells the agent that the run resumes when each of its questions has an answer", () => {
    expect(systemAppend()).toContain(
      "The run pauses after ask_question. It resumes when each of its questions has an answer, with all the answers in one message.",
    );
  });
});

describe("review prompt", () => {
  it("shows the status and the verdicts of each finding", async () => {
    const { fake, client } = fakeClient();
    const r = review();
    const b1 = r.findings[0]!;
    const later = (s: number) => new Date(Date.parse(b1.createdAt) + s * 1000).toISOString();
    const disputed = {
      ...b1,
      status: "answered" as const,
      answers: [...b1.answers, { ...b1.answers[0]!, id: "a2", body: "Guarded both.", fixedIn: null, pinningTest: null, createdAt: later(2) }],
      verdicts: [{ ...verdictOf(b1.id, { verdict: "disputed", body: "The second path still crashes.", authorRunId: "run2" }), createdAt: later(1) }],
    };
    const n1 = {
      ...b1,
      id: "f2",
      label: "N1",
      severity: "non-blocking" as const,
      status: "accepted" as const,
      verdicts: [{ ...verdictOf("f2", { verdict: "accepted", body: "Holds.", authorRunId: "run2" }), createdAt: later(1) }],
    };
    fake.reviews.get.mockResolvedValueOnce({ ...r, findings: [disputed, n1] });
    expect(await resumePrompt(client, wakeup({ reason: "review-answered", refId: r.id }))).toBe(
      [
        "The findings of review r1 on buzdyk/watchtower#7 at abc1234 have answers. These findings wait for your verdict: B1. Continue the work.",
        "",
        "B1 (blocking, answered) src/a.ts:3",
        "Scenario: Null input crashes.",
        "Fix: Guard it.",
        "Answer (fix): Guarded. [fixed in def5678, pinning test test/a.test.ts]",
        "Verdict (disputed): The second path still crashes.",
        "Answer (fix): Guarded both.",
        "",
        "N1 (non-blocking, accepted) src/a.ts:3",
        "Scenario: Null input crashes.",
        "Fix: Guard it.",
        "Answer (fix): Guarded. [fixed in def5678, pinning test test/a.test.ts]",
        "Verdict (accepted): Holds.",
      ].join("\n"),
    );
  });

  it("the dispute prompt names the finding, says that it is open again, and shows the verdict", async () => {
    const { fake, client } = fakeClient();
    const b1 = review().findings[0]!;
    const verdict = { ...verdictOf(b1.id, { verdict: "disputed", body: "The second path still crashes.", authorRunId: "run2" }), createdAt: new Date(Date.parse(b1.createdAt) + 1000).toISOString() };
    fake.findings.get.mockResolvedValueOnce({ ...b1, status: "open", verdicts: [verdict] });
    expect(await resumePrompt(client, wakeup({ reason: "review-disputed", refId: b1.id }))).toBe(
      [
        "The reviewer disputed your answer to finding B1 (f1) of review r1. The finding is open again and needs a new answer. Read the verdict, then answer the finding again with answer_finding and findingId f1. Continue the work.",
        "",
        "B1 (blocking, open) src/a.ts:3",
        "Scenario: Null input crashes.",
        "Fix: Guard it.",
        "Answer (fix): Guarded. [fixed in def5678, pinning test test/a.test.ts]",
        "Verdict (disputed): The second path still crashes.",
      ].join("\n"),
    );
    expect(fake.findings.get).toHaveBeenCalledWith("f1");
    expect(fake.reviews.get).not.toHaveBeenCalled();
  });

  it("shows the extraction of a filed answer, then its Linear issue", async () => {
    const { fake, client } = fakeClient();
    const r = review();
    const b1 = r.findings[0]!;
    const filed = { ...b1.answers[0]!, triage: "file" as const, body: "Later.", fixedIn: null, pinningTest: null, extractionId: "ex1" };
    fake.reviews.get.mockResolvedValueOnce({ ...r, findings: [{ ...b1, answers: [filed] }] });
    expect(await resumePrompt(client, wakeup({ reason: "review-answered", refId: r.id }))).toContain(
      "Answer (file): Later. [filed as extraction ex1]",
    );
    fake.reviews.get.mockResolvedValueOnce({ ...r, findings: [{ ...b1, answers: [{ ...filed, linkedIssue: "WT-200" }] }] });
    expect(await resumePrompt(client, wakeup({ reason: "review-answered", refId: r.id }))).toContain(
      "Answer (file): Later. [filed as WT-200]",
    );
  });

  it("names the status of the extraction of a filed answer", async () => {
    const { fake, client } = fakeClient();
    const r = review();
    const b1 = r.findings[0]!;
    const base = { ...b1.answers[0]!, triage: "file" as const, body: "Later.", fixedIn: null, pinningTest: null };
    const rows = [
      [{ linkedIssue: "WT-30", extractionId: null, extractionStatus: null }, "filed as WT-30"],
      [{ linkedIssue: null, extractionId: "ex1", extractionStatus: "unfiled" }, "filed as extraction ex1"],
      [{ linkedIssue: "WT-200", extractionId: "ex1", extractionStatus: "filed" }, "filed as WT-200"],
      [{ linkedIssue: null, extractionId: "ex1", extractionStatus: "dropped" }, "filed as extraction ex1 (dropped)"],
      [{ linkedIssue: null, extractionId: "ex1", extractionStatus: "fixing" }, "filed as extraction ex1 (fixing)"],
      [{ linkedIssue: null, extractionId: "ex1", extractionStatus: "fixed" }, "filed as extraction ex1 (fixed)"],
    ] as const;
    for (const [answer, refs] of rows) {
      fake.reviews.get.mockResolvedValueOnce({ ...r, findings: [{ ...b1, answers: [{ ...base, ...answer }] }] });
      const prompt = await resumePrompt(client, wakeup({ reason: "review-answered", refId: r.id }));
      expect(prompt.split("\n")).toContain(`Answer (file): Later. [${refs}]`);
    }
  });

  it("says when no finding waits for a verdict", async () => {
    const { fake, client } = fakeClient();
    const r = review();
    fake.reviews.get.mockResolvedValueOnce({ ...r, findings: r.findings.map((f) => ({ ...f, status: "accepted" as const })) });
    expect(await resumePrompt(client, wakeup({ reason: "review-answered", refId: r.id }))).toMatch(
      /^The findings of review r1 .* have answers\. No finding waits for your verdict\. Continue the work\.$/m,
    );
  });

  it("names the findings with no answer: the reviewer added them after the wakeup", async () => {
    const { fake, client } = fakeClient();
    const r = review();
    const b2 = { ...r.findings[0]!, id: "f2", label: "B2", status: "open" as const, answers: [] };
    fake.reviews.get.mockResolvedValueOnce({ ...r, findings: [{ ...r.findings[0]!, status: "answered" as const }, b2] });
    expect(await resumePrompt(client, wakeup({ reason: "review-answered", refId: r.id }))).toMatch(
      /^These findings of review r1 on buzdyk\/watchtower#7 at abc1234 have no answer: B2\. These findings wait for your verdict: B1\. Continue the work\.$/m,
    );
  });

  it("does not name a disputed finding as a finding with no answer: it is open, but it has an answer", async () => {
    const { fake, client } = fakeClient();
    const r = review();
    const b1 = r.findings[0]!;
    const verdict = verdictOf(b1.id, { verdict: "disputed", body: "The second path still crashes.", authorRunId: "run2" });
    fake.reviews.get.mockResolvedValueOnce({ ...r, findings: [{ ...b1, status: "open" as const, verdicts: [verdict] }] });
    expect(await resumePrompt(client, wakeup({ reason: "review-answered", refId: r.id }))).toMatch(
      /^The findings of review r1 .* have answers\. No finding waits for your verdict\. Continue the work\.$/m,
    );
  });

  it("ends a review prompt with the line of the open question when the run waits for an answer", async () => {
    const { fake, client } = fakeClient();
    const open = "Your question to the user is still open. Do not ask it again. Its answer comes in a later turn.";
    for (const reason of ["review-answered", "review-disputed"] as const) {
      const refId = reason === "review-answered" ? "r1" : "f1";
      const without = await resumePrompt(client, wakeup({ reason, refId }));
      expect(without).not.toContain(open);
      expect(await resumePrompt(client, wakeup({ reason, refId }), true)).toBe([without, "", open].join("\n"));
    }
    expect(fake.reviews.get).toHaveBeenCalledTimes(2);
    expect(fake.findings.get).toHaveBeenCalledTimes(2);
  });
});

describe("ops prompts", () => {
  it("a release calls op_resolve after a conflict of the check, and a pull does not (ADR 0041)", () => {
    const release = opsPrompt("release", "WT");
    expect(release).toContain("When op_execute gives next, its check found a conflict of origin/main and the local commits, and nothing moved. Call op_resolve");
    expect(release).toContain("When it gives waiting true, the session asked the user, and the run waits: end your turn. When your question has an answer, call op_resolve again.");
    expect(release).toContain("When op_resolve gives status asked-stop or failed, call op_finish with status failed and the reason. Do not call op_health.");
    expect(release).toContain("Use status done when op_execute, or op_resolve, gave exit code 0");
    expect(opsSystemPrompt()).toContain("You have only these tools: op_check, op_execute, op_resolve, op_health, ask_question and op_finish.");
    expect(opsSystemPrompt()).toContain("op_resolve is only for a release whose op_execute found a conflict.");
    expect(opsPrompt("pull", "WT")).not.toContain("op_resolve");
  });

  it("release of a project: the steps of the fetch, with no merge, no op_health and no op_resolve", () => {
    const release = opsPrompt("release", "NS");
    expect(release).toBe([...PROJECT_RELEASE_STEPS, "Do the steps in this order."].join("\n"));
    expect(release).toContain("The command is `git fetch origin main`");
    for (const absent of ["op_health", "op_resolve", "git merge", "make install", "make up"]) expect(release, absent).not.toContain(absent);
    expect(opsPrompt("release", "WT")).not.toBe(release);
  });

  it("restart: a release of a project gets its own steps, and each other action the prompt of WT", () => {
    for (const [action, team] of [["release", "WT"], ["up", "WT"], ["pull", "WT"], ["runner", "WT"], ["runner", "NS"]] as const) expect(opsRestartPrompt(action, team), `${action} ${team}`).toBe(OPS_RESTART_PROMPT);
    const release = opsRestartPrompt("release", "NS");
    for (const absent of ["op_health", "op_resolve", "does not run again"]) expect(release, absent).not.toContain(absent);
    for (const step of ["1. Call op_check.", "3. Call op_execute.", "4. Call op_finish.", "op_execute runs it again"]) expect(release, step).toContain(step);
  });

  // The refusal of op_finish while op_execute runs is not a reason to end the run failed (WT-800).
  it("system: op_finish that refuses while op_execute runs gets a new call with the status of the result", () => {
    expect(opsSystemPrompt()).toContain(
      "When op_finish refuses because op_execute is in progress, wait for the result of op_execute. Then call op_finish with the status that the result gives.",
    );
  });

  // A merge that exited 0 happened, also when git cannot read HEAD after it (ADR 0017).
  it("pull: a missing headMoved says that the merge can have moved HEAD only after a merge that failed", () => {
    const prompt = opsPrompt("pull");
    expect(prompt).toContain(
      "When the merge failed and op_execute gives no headMoved, git cannot read HEAD after the merge: say that the merge can have moved HEAD.",
    );
    expect(prompt).toContain("When the merge exited 0 and op_execute gives no headMoved, do not say that the merge can have moved HEAD: the merge ended.");
    expect(prompt).not.toContain("When op_execute gives no headMoved");
  });

  // The supervisor aborts only the merge of the run, and git merge --abort can fail (ADR 0035).
  it("pull and release: the conflict line reads aborted", () => {
    for (const action of ["pull", "release"] as const) {
      const prompt = opsPrompt(action);
      expect(prompt).toContain("When op_execute gives aborted, list the files in conflicts. With no conflicts field, git cannot read the files with a conflict: say so.");
      expect(prompt).toContain(
        "When aborted is true, the supervisor aborted the merge, so HEAD did not move. When aborted is false, say that the merge stays in progress and that a person ends it.",
      );
      expect(prompt).toContain("Do not resolve a conflict yourself: you have no tools that edit files.");
      expect(prompt).not.toContain("When op_execute gives conflicts, list the files. The supervisor aborted the merge");
    }
  });

  // When git cannot read MERGE_HEAD before the merge step, the merge step fails with no merge and no abort (ADR 0035).
  it("pull and release: the conflict lines read mergeNotRun", () => {
    for (const action of ["pull", "release"] as const) {
      expect(opsPrompt(action)).toContain(
        "When op_execute gives mergeNotRun, git could not read MERGE_HEAD, so the merge did not run and nothing was pushed: say so.",
      );
    }
  });

  // The check of git merge-tree stops the merge before it runs, and git reset --merge follows a failed abort (ADR 0041).
  it("pull and release: the conflict lines read conflictCheck and resetMerge", () => {
    for (const action of ["pull", "release"] as const) {
      const prompt = opsPrompt(action);
      expect(prompt).toContain(
        "When op_execute gives resetMerge true, `git merge --abort` failed, and `git reset --merge` put the checkout back at HEAD: say so.",
      );
      expect(prompt).toContain(
        "When conflictCheck has conflicts that are not empty, list the files: the check found a conflict, so the merge did not run and HEAD did not move.",
      );
      expect(prompt).toContain(
        "When conflictCheck has error, say that the check failed and that the conflict is not known. Do not say that the merge has a conflict.",
      );
    }
  });

  // runner, up and release drain with no question (WT-997): op_execute drains just before the restart.
  it("runner, up and release: the steps have no ask_question for running runs, and op_execute drains", () => {
    for (const prompt of [opsPrompt("runner"), opsPrompt("up"), opsPrompt("release"), opsPrompt("runner", "NS")]) {
      expect(prompt).not.toContain("ask_question");
      expect(prompt).not.toContain('"go-on"');
      expect(prompt).not.toContain("Drain first");
      expect(prompt).toContain("Do not ask the user about running runs.");
      expect(prompt).toContain("it drains the runner.");
      expect(prompt).toContain("what to say about it in drainNote. Put drainNote in the summary.");
      expect(prompt).toContain('When op_execute gives stopped true, a person stopped the drain, and the restart did not run. Call op_finish with status failed and the summary "Stopped by the user."');
      // The steps are in order, with no gap.
      const numbers = prompt.split("\n").flatMap((line) => /^(\d+)\. /.exec(line)?.[1] ?? []).map(Number);
      expect(numbers).toEqual(numbers.map((_n, i) => i + 1));
    }
    expect(opsPrompt("release")).toContain("When stopped is true, the checkout stays pulled, and the follow-up waits for its button on the Ops page: say so.");
    expect(opsPrompt("pull")).not.toContain("drain");
    for (const prompt of [opsPrompt("runner"), opsPrompt("up"), opsPrompt("release")]) expect(prompt).not.toContain("drainWaits");
  });
});

// Load on the host is no way to prove a flaky test (WT-922). The rule is in the runner package, so each run with Bash
// gets it, also with a bundle that does not have it.
describe("the rule of no load in the prompts", () => {
  const lines = [
    /^Do not prove or reproduce a flaky test by load: no loops of a test suite, no runs of it in parallel, no stress-ng or other load tools\. Load on the host makes it slow for all runs and stacks on it\.$/m,
    /^Run a test once and read its output\. A flaky test goes to the user as a question or an extraction, with the output of the failed run\.$/m,
    /^Start a long check once and wait for its exit\. Do not poll its log in a loop\.$/m,
  ];
  const runs = {
    dev: systemAppend(true, true),
    "dev without Linear": systemAppend(false, true),
    handoff: systemAppend(true, true, { pr: 42 }, false, false, "/b/x"),
    "skim handoff": systemAppend(true, true, { pr: 42, shape: { proof: "output", review: "skim" } }),
    merge: systemAppend(true, true, { pr: 42, merge: true }),
    answer: systemAppend(true, true, { pr: 42, answer: true }, false, false, "/b/x"),
    check: checkSystemAppend(true, null, null, null, false),
    "check with the test tools": checkSystemAppend(true, 7, "/b/x", null, false),
  };

  // A run that changes code runs a whole suite two times, and only the failing test files between them (WT-1101).
  const suite = [
    /^For the first check of a change, run the tests of each changed package once\. AGENTS\.md of the repo names the command\.$/m,
    /^When tests fail, rerun only the failing test files \(`vitest run <file> …`, or `-t <name>` for one test\), until they pass\. Do not run the whole suite again to check a fix\.$/m,
    /^For the last check, run the tests of each changed package once more, after the fixes\.$/m,
    /^Do not run a whole suite in a loop, for any reason: no `for` or `while` loop, no script that runs the suite again, and no rerun of the same suite with no change of code between\.$/m,
  ];
  const checks = ["check", "check with the test tools"];

  it.each(Object.entries(runs))("gives the rule to a %s run", (_kind, append) => {
    for (const line of lines) expect(append).toMatch(line);
  });

  it.each(Object.entries(runs).filter(([kind]) => !checks.includes(kind)))("gives the rule of the failing test files to a %s run", (_kind, append) => {
    for (const line of suite) expect(append).toMatch(line);
  });

  it("gives no rule of the failing test files to a check run: it changes no code", () => {
    for (const kind of checks) for (const line of suite) expect(runs[kind as keyof typeof runs]).not.toMatch(line);
  });

  it("gives no rule to a chat or a scoping run: they have no Bash", () => {
    for (const append of [systemAppend(true, false, undefined, true, true, "/b/x"), systemAppend(true, true, undefined, false, true, "/b/x", false)]) {
      for (const line of [...lines, ...suite]) expect(append).not.toMatch(line);
    }
  });

  it("tells a handoff and an answer run to pass the rule to each subagent that runs tests", () => {
    const subagent =
      /^Tell each subagent that runs tests: do not prove or reproduce a flaky test by load \(no loops of a test suite, no runs of it in parallel, no stress-ng or other load tools\)\. Run the tests of each changed package once, then rerun only the failing test files \(`vitest run <file> …`, or `-t <name>` for one test\), until they pass, then run the tests of each changed package once more\. Do not run a whole suite in a loop, for any reason \(no `for` or `while` loop, no script that runs the suite again, and no rerun of the same suite with no change of code between\)\. Run a test once, and for a flaky test stop with `QUESTIONS — PR #42 <step>` and put the output of the failed run in its report\.$/m;
    expect(runs.handoff).toMatch(subagent);
    expect(runs.answer).toMatch(subagent);
    for (const append of [runs["skim handoff"], runs.merge, runs.dev]) expect(append).not.toContain("Tell each subagent that runs tests");
  });
});

describe("the resolver prompt (ADR 0041)", () => {
  it("says in step 3 that the supervisor runs the tests of the conflicted packages and the type check after the commit (WT-1045)", () => {
    const prompt = resolverPrompt({ head: "a".repeat(40), origin: "b".repeat(40), files: ["ops.ts"], branch: "release-merge-ops1" });
    const step3 = prompt.slice(prompt.indexOf("\n3. "), prompt.indexOf("\n4. "));
    expect(step3).toContain("After your commit, the supervisor runs the tests of each conflicted package and the type check in this worktree. Only its runs decide");
    // The prompt has no form rule for the test calls of the session: the supervisor reads none of them.
    expect(prompt).not.toContain("alone in its Bash call");
    expect(prompt).not.toContain("600000 ms");
  });
});

// The AGENTS.md of the bundle of the team ends the system prompt (WT-1165).
describe("the AGENTS.md of the team in the system prompt", () => {
  const section = `${TEAM_AGENTS_HEADING}\n# Rules\n\nUse tabs.`;
  const agents = "\n# Rules\n\nUse tabs.\n\n";

  it("gives the heading, then the content, and nothing for no content or only whitespace", () => {
    expect(TEAM_AGENTS_HEADING).toBe("The AGENTS.md of the team (from the bundle; the AGENTS.md of the repo wins on a conflict):");
    expect(teamAgentsLines(agents)).toEqual([TEAM_AGENTS_HEADING, "# Rules\n\nUse tabs."]);
    for (const none of [null, undefined, "", " \n\t\n"]) expect(teamAgentsLines(none)).toEqual([]);
  });

  // A subagent gets no system prompt: the main agent of a run that starts subagents gives each of them the path of the
  // file in the plugin directory. Only a handoff run with subagents and an answer run start them.
  const subagentLine = "Tell each subagent: the code rules of the team are in /b/AGENTS.md. The AGENTS.md of the repo wins on a conflict.";
  it.each<[string, boolean, (a: string | null) => string]>([
    ["dev", false, (a) => systemAppend(true, true, undefined, false, false, "/b", true, a)],
    ["scoping", false, (a) => systemAppend(true, true, undefined, false, true, "/b", false, a)],
    ["handoff", true, (a) => systemAppend(true, true, { pr: 12, shape: { proof: "output", review: "light" } }, false, false, "/b", true, a)],
    ["skim handoff", false, (a) => systemAppend(true, true, { pr: 12, shape: { proof: "output", review: "skim" } }, false, false, "/b", true, a)],
    ["merge", false, (a) => systemAppend(true, true, { pr: 12, merge: true }, false, false, "/b", true, a)],
    ["answer", true, (a) => systemAppend(true, true, { pr: 12, answer: true }, false, false, "/b", true, a)],
    ["answer with no plugin directory", false, (a) => systemAppend(true, true, { pr: 12, answer: true }, false, false, null, true, a)],
    ["chat", false, (a) => systemAppend(true, false, undefined, true, true, "/b", true, a)],
    ["check", false, (a) => checkSystemAppend(true, 12, "/b", a, false)],
    ["check with a test PR error", false, (a) => checkSystemAppend(false, { error: "no PR" }, "/b", a, false)],
  ])("the %s append ends with the section, has the subagent line: %s, and has neither with no content or only whitespace", (_name, subagent, build) => {
    const lines = build(agents).split("\n");
    expect(build(agents).endsWith(`\n${section}`)).toBe(true);
    expect(lines.filter((l) => l === subagentLine)).toHaveLength(subagent ? 1 : 0);
    expect(lines.filter((l) => l !== subagentLine).join("\n")).toBe(`${build(null)}\n${section}`);
    expect(build(" \n ")).toBe(build(null));
    expect(build(null)).not.toContain(TEAM_AGENTS_HEADING);
    expect(build(null)).not.toContain("code rules of the team");
  });

  it("is not in the system prompt of an ops turn of the supervisor", () => {
    expect(opsSystemPrompt()).not.toContain(TEAM_AGENTS_HEADING);
  });
});
