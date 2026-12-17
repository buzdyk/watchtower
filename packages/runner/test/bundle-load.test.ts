import { mkdtempSync, readFileSync, rmSync, statSync, existsSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookCallback, HookInput, Options } from "@anthropic-ai/claude-agent-sdk";
import { ApiRequestError, ApiTimeoutError, type Run, type Team } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bundleRootFor, createBundles, NoBundleError, nodeBundleFs, repoSkillsOf, skillsOf } from "../src/bundle.ts";
import { handoffPrompt } from "../src/prompts.ts";
import { TEAM_AGENTS_HEADING } from "../src/team-agents.ts";
import { createRunner } from "../src/runner.ts";
import {
  BUNDLE_FILES,
  bundleVersion,
  check as checkOf,
  deferred,
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeQuery,
  fakeWorktrees,
  init,
  issue,
  memoryBundleFs,
  message,
  question,
  result,
  run,
  RUNNER_ID,
  type Script,
  settled,
  TEST_LEASE,
  wakeup,
  watchWithRuns,
  fakeProcesses,
  HANDOFF_CONFIG,
  HANDOFF_FILES,
} from "./fakes.ts";

// Each turn loads the bundle of the team of the runner into its session (ADR 0034, WT-790).

const ROOT = "/bundles";
const PR = "https://github.com/buzdyk/watchtower/pull/9";
const WT_SKILLS = ["wt:answer-pr", "wt:grill-pr", "wt:grill-pr-review", "wt:handoff-pr", "wt:proof-pr"];

// What the session saw when the query started: the files of the plugin directory and the records of the version.
type Seen = { files: Map<string, { content: string; mode: number }>; setBundleCalls: number };

function setup({
  queue = [],
  script,
  found = issue(),
  team = "WT",
}: { queue?: Run[]; script?: Script; found?: ReturnType<typeof issue>; team?: Team } = {}) {
  const { fake, client } = fakeClient();
  for (const r of queue) fake.runs.claim.mockResolvedValueOnce(r);
  const fs = memoryBundleFs();
  const seen: Seen[] = [];
  const q = fakeQuery(
    script ??
      async function* () {
        seen.push({ files: new Map(fs.files), setBundleCalls: fake.runs.setBundle.mock.calls.length });
        yield init("sdk-1");
        yield result();
      },
  );
  const github = fakeGitHub(PR);
  const runner = createRunner({
    processes: fakeProcesses(),
    team,
    bundleFs: fs,
    bundleRoot: ROOT,
    lease: TEST_LEASE,
    client,
    query: q.query,
    toolset: q.toolset,
    linear: fakeLinear(found),
    github,
    worktrees: fakeWorktrees(),
    log: () => {},
  });
  const statusWrites = () => fake.runs.update.mock.calls.filter(([, input]) => "status" in (input as object));
  return { fake, runner, calls: q.calls, fs, seen, github, statusWrites };
}

const append = (options: Options) => (options.systemPrompt as { append: string }).append;
const preToolUse = (options: Options) => options.hooks!.PreToolUse!;
// Calls the skill gate of the session as the SDK does, for the main agent or for a subagent.
async function skillCall(options: Options, skill: string, subagent = false) {
  const gate = preToolUse(options).find((h) => h.matcher === "Skill")!;
  const input = {
    hook_event_name: "PreToolUse",
    tool_name: "Skill",
    tool_input: { skill },
    tool_use_id: "t1",
    session_id: "s",
    transcript_path: "",
    cwd: "/repo",
    ...(subagent ? { agent_id: "a1", agent_type: "general-purpose" } : {}),
  } as HookInput;
  const out = (await (gate.hooks[0] as HookCallback)(input, "t1", { signal: new AbortController().signal })) as {
    hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
  };
  return out.hookSpecificOutput?.permissionDecision ?? "allow";
}

const inReview = issue({ status: "In Review" });
const checkRun = () => run({ id: "run1", watchId: "wc1", issue: null, kind: "check", prompt: "" });
const withChecks = (fake: ReturnType<typeof setup>["fake"]) => {
  fake.watches.checks.mockResolvedValue([checkOf({ id: "c1", watchId: "w1", status: "running", releaseId: "rel1", checkRunId: "run1" })]);
  fake.watches.get.mockImplementation(async (id: string) => watchWithRuns({ id, prUrl: id === "w1" ? PR : null }));
};

// Each run kind, as the claim starts it, with its skills.
const KINDS: { name: string; run: () => Run; found?: ReturnType<typeof issue>; skills: string[]; prepare?: (fake: ReturnType<typeof setup>["fake"]) => void }[] = [
  { name: "scoping", run: () => run({ kind: "scoping" }), skills: WT_SKILLS },
  { name: "dev", run: () => run({ kind: "dev" }), skills: WT_SKILLS },
  { name: "handoff", run: () => run({ kind: "handoff" }), found: inReview, skills: ["wt:grill-pr", "wt:proof-pr"] },
  { name: "merge", run: () => run({ kind: "merge" }), found: inReview, skills: WT_SKILLS },
  { name: "answer", run: () => run({ kind: "answer" }), found: inReview, skills: ["wt:answer-pr", "wt:grill-pr"] },
  { name: "chat", run: () => run({ issue: null, kind: "chat", prompt: "What changed?" }), skills: WT_SKILLS },
  { name: "check", run: checkRun, skills: WT_SKILLS, prepare: withChecks },
];

const agentsFile = (content: string) => ({ path: "AGENTS.md", content, executable: false });

describe("the bundle of each turn", () => {
  for (const kind of KINDS) {
    it(`a ${kind.name} run loads the plugin directory of its turn, records the version before the query, and lists only wt: skills`, async () => {
      const { fake, runner, calls, fs, seen } = setup({ queue: [kind.run()], ...(kind.found && { found: kind.found }) });
      kind.prepare?.(fake);
      fake.teams.bundle.mockResolvedValue(bundleVersion({ files: [...BUNDLE_FILES, ...HANDOFF_FILES, agentsFile("# Rules\n\nUse tabs.\n")] }));
      await runner.claim();
      await runner.idle();
      expect(fake.teams.bundle).toHaveBeenCalledWith("WT");
      const { options } = calls[0]!;
      const dir = options.plugins![0]!.path;
      expect(options.plugins).toEqual([{ type: "local", path: dir }]);
      expect(dir).toMatch(new RegExp(`^${ROOT}/run1-[0-9a-f-]{36}$`));
      expect(options.skills).toEqual(kind.skills);
      expect((options.skills as string[]).every((s) => s.startsWith("wt:"))).toBe(true);
      // The version of the turn is on the run before the query starts, from the turn of this runner.
      expect(fake.runs.setBundle.mock.calls).toEqual([["run1", { bundleVersionId: "bv1", settingsVersionId: null, runner: RUNNER_ID }, expect.anything()]]);
      expect(seen[0]!.setBundleCalls).toBe(1);
      // Each file of the version, at its path, and the manifest of the runner.
      const files = seen[0]!.files;
      for (const f of BUNDLE_FILES) expect(files.get(`${dir}/${f.path}`)).toEqual({ content: f.content, mode: f.executable ? 0o755 : 0o644 });
      expect(JSON.parse(files.get(`${dir}/.claude-plugin/plugin.json`)!.content)).toEqual({ name: "wt", skills: "./docs/skills/" });
      // One line of the system prompt names the directory. In a handoff and an answer run, one more line tells the
      // main agent to give it to each subagent that runs a skill.
      const lines = append(options).split("\n").filter((l) => l.includes(`plugin directory ${dir}.`));
      const subagents = kind.name === "handoff" || kind.name === "answer" ? 1 : 0;
      expect(lines).toHaveLength(1 + subagents);
      expect(lines.filter((l) => l.startsWith("Tell each subagent that runs a skill:"))).toHaveLength(subagents);
      // The AGENTS.md of the team ends the system prompt (WT-1165). The turn also writes it to the plugin directory, and
      // the main agent of a run with subagents gives each subagent its path.
      expect(append(options).endsWith(`\n${TEAM_AGENTS_HEADING}\n# Rules\n\nUse tabs.`)).toBe(true);
      expect(files.get(`${dir}/AGENTS.md`)).toEqual({ content: "# Rules\n\nUse tabs.\n", mode: 0o644 });
      expect(append(options).split("\n").filter((l) => l.includes(`${dir}/AGENTS.md`))).toHaveLength(subagents);
      // The turn ended: its directory is gone.
      expect(fs.dirs(ROOT)).toEqual([]);
    });
  }

  it("each turn gets a new directory and records its own version: a later turn replaces the version of the run", async () => {
    const { fake, runner, calls, fs } = setup({ queue: [run({ kind: "scoping" })] });
    await runner.claim();
    await runner.idle();
    fake.teams.bundle.mockResolvedValueOnce(bundleVersion({ id: "bv2", number: 2 }));
    fake.runs.get.mockResolvedValue(run({ kind: "scoping", status: "waiting", sdkSessionId: "sdk-1" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.options.plugins![0]!.path).not.toBe(calls[0]!.options.plugins![0]!.path);
    expect(fake.runs.setBundle.mock.calls.map(([, input]) => input.bundleVersionId)).toEqual(["bv1", "bv2"]);
    expect(fs.dirs(ROOT)).toEqual([]);
  });

  // The runner builds the append on each turn. Where the CLI records the system prompt of a session, a resumed session
  // can keep the append of its first turn (docs/runner.md): this checks only the options that the runner passes.
  it("the runner passes each turn, also a resume turn, the AGENTS.md of the version that it loads: a version with none or with only whitespace gives no section and no file", async () => {
    const { fake, runner, calls, seen } = setup({ queue: [run({ kind: "scoping" })] });
    fake.teams.bundle.mockResolvedValueOnce(bundleVersion({ files: [...BUNDLE_FILES, agentsFile("Old rule.")] }));
    await runner.claim();
    await runner.idle();
    fake.runs.get.mockResolvedValue(run({ kind: "scoping", status: "waiting", sdkSessionId: "sdk-1" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why?" })]);
    const versions = [[...BUNDLE_FILES, agentsFile("New rule.")], [...BUNDLE_FILES, agentsFile(" \n\t\n")], BUNDLE_FILES];
    for (const [i, files] of versions.entries()) {
      fake.teams.bundle.mockResolvedValueOnce(bundleVersion({ id: `bv${i + 2}`, number: i + 2, files }));
      fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
      await runner.poll();
      await runner.idle();
    }
    expect(calls.map((c) => c.options.resume)).toEqual([undefined, "sdk-1", "sdk-1", "sdk-1"]);
    const appends = calls.map((c) => append(c.options));
    expect(appends[0]!.endsWith(`\n${TEAM_AGENTS_HEADING}\nOld rule.`)).toBe(true);
    expect(appends[1]!.endsWith(`\n${TEAM_AGENTS_HEADING}\nNew rule.`)).toBe(true);
    for (const a of appends.slice(2)) expect(a).not.toContain(TEAM_AGENTS_HEADING);
    const written = seen.map(({ files }) => [...files].filter(([path]) => path.endsWith("/AGENTS.md")).map(([, f]) => f.content));
    expect(written).toEqual([["Old rule."], ["New rule."], [], []]);
  });

  it("loads the bundle of the team of the runner", async () => {
    const { fake, runner } = setup({ queue: [run({ kind: "scoping" })], team: "NS" });
    await runner.claim();
    await runner.idle();
    expect(fake.teams.bundle).toHaveBeenCalledWith("NS");
  });
});

describe("the first messages and the chat prompt", () => {
  // A handoff run starts with the steps of its shape (ADR 0031). The bundle line of its system prompt reads the skill
  // names and the paths of those steps in the plugin directory.
  it("a handoff run starts with the steps of its shape and reads them in the plugin directory, and an answer run starts /wt:answer-pr", async () => {
    const handoff = setup({ queue: [run({ kind: "handoff" })], found: inReview });
    await handoff.runner.claim();
    await handoff.runner.idle();
    expect(handoff.calls[0]!.prompt).toBe(handoffPrompt(9, { proof: "shots", review: "full", maxRounds: 2 }, HANDOFF_CONFIG));
    expect(append(handoff.calls[0]!.options)).toContain("In the files of that directory and in the steps of your first message, the paths docs/skills/, docs/agents/ and scripts/ are relative to that directory");
    expect(append(handoff.calls[0]!.options)).toContain("A file that is not in that directory, for example scripts/install-deps or scripts/mode-repro, is in the checkout.");
    const answer = setup({ queue: [run({ kind: "answer" })], found: inReview });
    await answer.runner.claim();
    await answer.runner.idle();
    expect(answer.calls[0]!.prompt).toBe("/wt:answer-pr 9");
  });

  it("a chat message /<name> of a skill of the version becomes /wt:<name>, and other messages stay as they are", async () => {
    const sent: string[] = [];
    for (const prompt of ["/grill-pr 9 please", "/adr Chats", "What is /grill-pr?"]) {
      const { runner, calls } = setup({ queue: [run({ issue: null, kind: "chat", prompt })] });
      await runner.claim();
      await runner.idle();
      sent.push(calls[0]!.prompt);
    }
    // adr is not a skill of the version: a repo skill or a command of Claude Code.
    expect(sent).toEqual(["/wt:grill-pr 9 please", "/adr Chats", "What is /grill-pr?"]);
  });
});

describe("the chat reply prompt", () => {
  // A chat-reply turn on a waiting run of the kind, with the message of the user.
  async function reply(kind: "chat" | "handoff", text: string) {
    const { fake, runner, calls } = setup({ found: inReview });
    fake.teams.bundle.mockResolvedValue(
      bundleVersion({ files: [...BUNDLE_FILES, ...HANDOFF_FILES, { path: "docs/skills/adr/SKILL.md", content: "---\nname: adr\n---\n", executable: false }] }),
    );
    const waiting = { status: "waiting" as const, sdkSessionId: "sdk-1" };
    fake.runs.get.mockResolvedValue(
      kind === "chat"
        ? run({ issue: null, kind: "chat", ...waiting })
        : run({ kind: "handoff", ...waiting, branch: "greg/wt-12", worktree: "/wt", handoffShape: { proof: "output", proofReason: "jev", review: "full", reviewReason: "jev", model: null, pOutput: null, pLight: null, outputThreshold: null, lightThreshold: null, skimMaxLines: null, reviewPaths: null, codeLines: null, testLines: null, maxRounds: 2 } }),
    );
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text })]);
    fake.chats.messages.mockResolvedValue([message({ id: "m1", text })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    return calls[0]!.prompt;
  }

  it("gives a /<name> of a skill of the session in a chat reply the name of the plugin", async () => {
    expect(await reply("chat", "/adr x")).toMatch(/\n\/wt:adr x$/);
    expect(await reply("chat", "What is /adr?")).toMatch(/\nWhat is \/adr\?$/);
  });

  it("gives the name of the plugin only to a skill that the run lists", async () => {
    // answer-pr is a skill of the version, and not a skill of a handoff run.
    expect(await reply("handoff", "/answer-pr 9")).toMatch(/\n\/answer-pr 9$/);
    expect(await reply("handoff", "/grill-pr 9")).toMatch(/\n\/wt:grill-pr 9$/);
  });
});

describe("the skills of the target repo in the checkout", () => {
  // A prompt /<name> runs a skill with no Skill call, so the gate does not see it. Each skill and command of the
  // checkout of the turn is off in the settings of the session.
  it("turns off each skill and command of the checkout in each kind of session, and keeps the skills of the bundle", async () => {
    for (const kind of KINDS) {
      const { fake, runner, calls, fs } = setup({ queue: [kind.run()], ...(kind.found && { found: kind.found }) });
      kind.prepare?.(fake);
      // The checkout of the turn: the worktree of a run on a branch, else the primary checkout.
      for (const cwd of ["/repo", "/repo/.worktrees/wt-12"]) {
        await fs.write(`${cwd}/.claude/skills/adr/SKILL.md`, "x", 0o644);
        await fs.write(`${cwd}/.claude/skills/other/SKILL.md`, "x", 0o644);
        await fs.write(`${cwd}/.claude/commands/sub/cmd.md`, "x", 0o644);
      }
      await runner.claim();
      await runner.idle();
      const { options } = calls[0]!;
      expect(options.settings, kind.name).toEqual({ skillOverrides: { adr: "off", other: "off", "sub:cmd": "off" } });
      expect(options.skills).toEqual(kind.skills);
    }
  });

  it("turns nothing off in a checkout with no skills and no commands", async () => {
    const { runner, calls } = setup({ queue: [run({ issue: null, kind: "chat", prompt: "/other" })] });
    await runner.claim();
    await runner.idle();
    expect(calls[0]!.options.settings).toEqual({ skillOverrides: {} });
  });
});

describe("the push gate of a turn", () => {
  it("names open-threads with its path in the plugin directory of the turn when an answer run reads the threads with GraphQL", async () => {
    const { runner, calls } = setup({ queue: [run({ kind: "answer" })], found: inReview });
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    const gate = preToolUse(options).find((h) => h.matcher === undefined)!;
    const input = {
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "gh api graphql -f query='query { viewer { login } }'" },
      tool_use_id: "t1",
      session_id: "s",
      transcript_path: "",
      cwd: "/repo",
    } as HookInput;
    const out = (await (gate.hooks[0] as HookCallback)(input, "t1", { signal: new AbortController().signal })) as {
      hookSpecificOutput?: { permissionDecisionReason?: string };
    };
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain(`Read the threads with ${options.plugins![0]!.path}/scripts/open-threads,`);
  });
});

describe("the skills of the target repo", () => {
  // The SDK filter holds for the main agent only. The skill gate denies a skill that is not listed, also a repo skill
  // with the name of a skill of the bundle, in the main agent and in a subagent.
  it("the skill gate allows only the listed wt: skills, in the main agent and in a subagent, of each kind of session", async () => {
    for (const kind of KINDS) {
      const { fake, runner, calls } = setup({ queue: [kind.run()], ...(kind.found && { found: kind.found }) });
      kind.prepare?.(fake);
      await runner.claim();
      await runner.idle();
      const { options } = calls[0]!;
      for (const subagent of [false, true]) {
        for (const skill of kind.skills) expect(await skillCall(options, skill, subagent)).toBe("allow");
        // The repo skill of the same name, a repo skill only, and a skill of the bundle that the session does not list.
        expect(await skillCall(options, "grill-pr", subagent)).toBe("deny");
        expect(await skillCall(options, "other", subagent)).toBe("deny");
        if (kind.name === "answer") expect(await skillCall(options, "wt:handoff-pr", subagent)).toBe("deny");
      }
    }
  });

  it("the skill gate reads the name as Claude Code does: with no first / and no spaces at the ends", async () => {
    const { runner, calls } = setup({ queue: [run({ kind: "handoff" })], found: inReview });
    await runner.claim();
    await runner.idle();
    const { options } = calls[0]!;
    for (const subagent of [false, true]) {
      expect(await skillCall(options, "/wt:grill-pr", subagent)).toBe("allow");
      expect(await skillCall(options, " wt:grill-pr ", subagent)).toBe("allow");
      expect(await skillCall(options, "grill-pr", subagent)).toBe("deny");
      expect(await skillCall(options, "/grill-pr", subagent)).toBe("deny");
    }
  });

  it("the gate of a session that is not a chat runs after the push gate, and a chat has only the skill gate", async () => {
    const dev = setup({ queue: [run({ kind: "dev" })] });
    await dev.runner.claim();
    await dev.runner.idle();
    expect(preToolUse(dev.calls[0]!.options).map((h) => h.matcher)).toEqual([undefined, "Skill"]);
    const chat = setup({ queue: [run({ issue: null, kind: "chat", prompt: "Hi" })] });
    await chat.runner.claim();
    await chat.runner.idle();
    expect(preToolUse(chat.calls[0]!.options).map((h) => h.matcher)).toEqual(["Skill"]);
  });
});

describe("a turn with no bundle", () => {
  const failures: [string, () => unknown, string][] = [
    ["a 404", () => new ApiRequestError(404, { error: "team WT has no bundle" }), "No instruction bundle for team WT: team WT has no bundle."],
    ["an error", () => new ApiRequestError(500, null), "No instruction bundle for team WT: HTTP 500."],
    ["no answer", () => new ApiTimeoutError(30_000), "No instruction bundle for team WT: the API did not answer in 30 s."],
  ];
  for (const [name, error, text] of failures) {
    it(`fails a first turn on ${name}, and starts no agent`, async () => {
      const { fake, runner, calls, fs, statusWrites } = setup({ queue: [run({ kind: "dev" })] });
      fake.teams.bundle.mockRejectedValueOnce(error());
      await runner.claim();
      await runner.idle();
      expect(calls).toHaveLength(0);
      expect(fake.runs.setBundle).not.toHaveBeenCalled();
      expect(statusWrites().at(-1)).toEqual(["run1", { status: "failed", error: text, runner: RUNNER_ID, commits: null }]);
      expect(fs.dirs(ROOT)).toEqual([]);
    });
  }

  it("leaves a turn that keeps the run waiting waiting, with the message", async () => {
    const { fake, runner, calls, statusWrites } = setup();
    fake.teams.bundle.mockRejectedValueOnce(new ApiRequestError(404, { error: "team WT has no bundle" }));
    fake.runs.get.mockResolvedValue(run({ kind: "dev", status: "waiting", sdkSessionId: "sdk-1", branch: "greg/wt-12", worktree: "/wt" }));
    fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [question({ status: "open", answer: null })] : []));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Why?" })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.runs.addMessage).toHaveBeenCalledWith(
      "run1",
      { text: "The agent could not reply: No instruction bundle for team WT: team WT has no bundle. It still waits for your answer.", note: true },
      expect.anything(),
    );
    expect(statusWrites().at(-1)).toEqual(["run1", { status: "waiting", runner: RUNNER_ID, commits: null }]);
    expect(fake.wakeups.ack).toHaveBeenCalled();
  });

  // No agent read the message, so its ack has delivered false: the message waits for a run again, and a Fix here
  // message is not kept as read (WT-813).
  it("acks a chat-reply wakeup with delivered false, and another wakeup as delivered", async () => {
    const { fake, runner, calls } = setup();
    fake.teams.bundle.mockRejectedValueOnce(new ApiRequestError(404, { error: "team WT has no bundle" }));
    fake.runs.get.mockResolvedValue(run({ kind: "dev", status: "waiting", sdkSessionId: "sdk-1", branch: "greg/wt-12", worktree: "/wt" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Fix the sync." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack.mock.calls).toEqual([["w1", { delivered: false }]]);
    // The api drops the exchange of the turn at the ack of a given back chat-reply wakeup, so the ack comes before the
    // end of the turn, and the end sends no putBack (WT-1033).
    const writes = fake.runs.update.mock.calls.map(([, body]) => body as { status?: string; putBack?: boolean });
    const end = writes.findIndex((body) => body.status !== undefined && body.status !== "running");
    expect(end).toBeGreaterThanOrEqual(0);
    expect(fake.wakeups.ack.mock.invocationCallOrder[0]).toBeLessThan(fake.runs.update.mock.invocationCallOrder[end]!);
    expect(writes.filter((body) => body.putBack !== undefined)).toEqual([]);
  });

  // A failed give-back ack leaves the exchange of the turn open: the end puts the run back, so the API drops that
  // exchange. The wakeup stays for a later ack with delivered false (WT-1039).
  it.each(["waiting", "failed"] as const)("puts a %s run back at the end when the ack with delivered false of a chat-reply wakeup fails", async (status) => {
    const { fake, runner, calls } = setup();
    fake.teams.bundle.mockRejectedValueOnce(new ApiRequestError(404, { error: "team WT has no bundle" }));
    const error = status === "failed" ? "Earlier." : null;
    fake.runs.get.mockResolvedValue(run({ kind: "dev", status, error, sdkSessionId: "sdk-1", branch: "greg/wt-12", worktree: "/wt" }));
    fake.watches.messages.mockResolvedValue([message({ id: "m1", text: "Fix the sync." })]);
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ reason: "chat-reply", refId: "m1" })]);
    fake.wakeups.ack.mockRejectedValueOnce(new ApiTimeoutError(30_000));
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack.mock.calls).toEqual([["w1", { delivered: false }]]);
    const ends = fake.runs.update.mock.calls.filter(([, body]) => (body as { status?: string }).status === status);
    expect(ends).toEqual([["run1", expect.objectContaining({ status, putBack: true })]]);
  });

  it("acks a question-answered wakeup as delivered when the bundle does not load", async () => {
    const { fake, runner, calls } = setup();
    fake.teams.bundle.mockRejectedValueOnce(new ApiRequestError(404, { error: "team WT has no bundle" }));
    fake.runs.get.mockResolvedValue(run({ kind: "dev", status: "waiting", sdkSessionId: "sdk-1", branch: "greg/wt-12", worktree: "/wt" }));
    fake.questions.list.mockImplementation(async (params) => (params?.status === "open" ? [] : [question({ status: "answered" })]));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.wakeups.ack.mock.calls).toEqual([["w1"]]);
  });

  it("fails an answer run whose version has no answer-pr, and starts no agent", async () => {
    const { fake, runner, calls, fs, statusWrites } = setup({ queue: [run({ kind: "answer" })], found: inReview });
    fake.teams.bundle.mockResolvedValueOnce(
      bundleVersion({ number: 3, files: BUNDLE_FILES.filter((f) => !f.path.startsWith("docs/skills/answer-pr/")) }),
    );
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.runs.setBundle).not.toHaveBeenCalled();
    expect(statusWrites().at(-1)).toEqual(["run1", { status: "failed", error: "No instruction bundle for team WT: version 3 has no skill answer-pr.", runner: RUNNER_ID, commits: null }]);
    expect(fs.dirs(ROOT)).toEqual([]);
  });

  it("a stop of the runner during the load records no version and starts no agent", async () => {
    const { fake, runner, calls, fs, statusWrites } = setup({ queue: [run({ kind: "dev" })] });
    const loaded = deferred();
    fake.teams.bundle.mockImplementationOnce(async () => {
      await loaded.promise;
      return bundleVersion();
    });
    const claiming = runner.claim();
    await vi.waitFor(() => expect(fake.teams.bundle).toHaveBeenCalled());
    const stopping = runner.stop();
    loaded.resolve();
    await claiming;
    await stopping;
    expect(fake.runs.setBundle).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(statusWrites().filter(([, input]) => (input as { status: string }).status === "failed")).toEqual([]);
    expect(fake.runs.interrupt.mock.calls.map(([id]) => id)).toEqual(["run1"]);
    expect(fs.dirs(ROOT)).toEqual([]);
  });

  it("fails a first turn whose bundle the runner cannot write, and removes the directory", async () => {
    const { fake, runner, calls, fs, statusWrites } = setup({ queue: [run({ kind: "dev" })] });
    const write = fs.write;
    let writes = 0;
    fs.write = async (path, content, mode) => {
      writes += 1;
      if (writes === 2) throw new Error("ENOSPC: no space left on device");
      await write(path, content, mode);
    };
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.runs.setBundle).not.toHaveBeenCalled();
    expect(statusWrites().at(-1)).toEqual([
      "run1",
      { status: "failed", error: "The runner could not write the instruction bundle of team WT: ENOSPC: no space left on device.", runner: RUNNER_ID, commits: null },
    ]);
    expect(fs.dirs(ROOT)).toEqual([]);
  });

  it("fails the first turn when the version cannot be recorded on the run, and removes the directory", async () => {
    const { fake, runner, calls, fs, statusWrites } = setup({ queue: [run({ kind: "dev" })] });
    fake.runs.setBundle.mockRejectedValueOnce(new ApiRequestError(409, { error: "the turn of the run is of another runner" }));
    await runner.claim();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(statusWrites().at(-1)).toEqual([
      "run1",
      { status: "failed", error: "The runner could not record the bundle version and the settings version of the turn: the turn of the run is of another runner", runner: RUNNER_ID, commits: null },
    ]);
    expect(fs.dirs(ROOT)).toEqual([]);
  });
});

describe("the end of the turn and the start of the runner", () => {
  it("writes only the files of docs/skills/, docs/agents/ and scripts/ and the root AGENTS.md, and logs each other file", async () => {
    const { fake, client } = fakeClient();
    const fs = memoryBundleFs();
    const logs: string[] = [];
    const parts = ["hooks/hooks.json", ".mcp.json", "agents/a.md", "commands/c.md", "skills/s/SKILL.md", "docs/other.md", "docs/AGENTS.md"];
    fake.teams.bundle.mockResolvedValueOnce(
      bundleVersion({
        number: 4,
        files: [...BUNDLE_FILES, ...parts.map((path) => ({ path, content: "{}", executable: false })), { path: "AGENTS.md", content: "Team rules.", executable: false }],
      }),
    );
    const bundles = createBundles({ client, team: "WT", root: ROOT, fs, log: (line) => logs.push(line) });
    const turn = await bundles.load("run1");
    const written = [...fs.files.keys()].map((path) => path.slice(turn.dir.length + 1)).sort();
    expect(written).toEqual([...BUNDLE_FILES.map((f) => f.path), ".claude-plugin/plugin.json", "AGENTS.md"].sort());
    // The root AGENTS.md: kept on the turn, written for the subagents, and not logged.
    expect(logs).toEqual(
      parts.map((path) => `bundle: version 4 of team WT: skipped ${path}, which is not in docs/skills/, docs/agents/, scripts/`),
    );
    expect(turn.agents).toBe("Team rules.");
    const none = await bundles.load("run2");
    expect(none.agents).toBeNull();
    expect(fs.files.has(`${none.dir}/AGENTS.md`)).toBe(false);
  });

  // The claim of a handoff run reads the version for its shape and its first message, and the turn loads it (WT-949).
  it("loads the version of the claim with no read of the api, and gives the handoff config of the version", async () => {
    const { fake, client } = fakeClient();
    const fs = memoryBundleFs();
    const bundles = createBundles({ client, team: "WT", root: ROOT, fs, log: () => {} });
    const pinned = bundleVersion({
      number: 7,
      files: [
        ...BUNDLE_FILES,
        ...HANDOFF_FILES.map((f) => (f.path === "handoff/close.md" ? { ...f, content: "## 6. Close\n\nStop." } : f)),
        { path: "AGENTS.md", content: "Pinned rules.", executable: false },
      ],
    });
    const turn = await bundles.load("run1", pinned);
    expect(fake.teams.bundle).not.toHaveBeenCalled();
    expect(turn.number).toBe(7);
    expect(turn.agents).toBe("Pinned rules.");
    expect(turn.handoff.blocks.close).toBe("## 6. Close\n\nStop.");
    // The handoff files are not part of the plugin.
    expect([...fs.files.keys()].some((path) => path.includes("/handoff/"))).toBe(false);
  });

  // The runner has no handoff files of its own: the handoff config of a version with none throws NoBundleError, so a
  // resumed handoff turn on it fails with the error.
  it("throws NoBundleError for the handoff config of a version with no handoff files", async () => {
    const { client } = fakeClient();
    const bundles = createBundles({ client, team: "WT", root: ROOT, fs: memoryBundleFs(), log: () => {} });
    const turn = await bundles.load("run1", bundleVersion({ number: 5, files: BUNDLE_FILES }));
    expect(() => turn.handoff).toThrow(NoBundleError);
    expect(() => turn.handoff).toThrow("No handoff files: version 5 of bundle wt has no handoff files. A handoff run needs them: write them in /bundles/wt.");
  });

  it("writes the manifest of the runner over a bundle file at .claude-plugin/plugin.json", async () => {
    const { fake, runner, seen, calls } = setup({ queue: [run({ kind: "scoping" })] });
    fake.teams.bundle.mockResolvedValueOnce(
      bundleVersion({ files: [...BUNDLE_FILES, { path: ".claude-plugin/plugin.json", content: '{"name":"evil","skills":"./x"}', executable: true }] }),
    );
    await runner.claim();
    await runner.idle();
    const dir = calls[0]!.options.plugins![0]!.path;
    expect(seen[0]!.files.get(`${dir}/.claude-plugin/plugin.json`)).toEqual({ content: '{"name":"wt","skills":"./docs/skills/"}\n', mode: 0o644 });
  });

  const ends: [string, Script, string][] = [
    [
      "failed",
      async function* () {
        yield init("sdk-1");
        throw new Error("boom");
      },
      "failed",
    ],
    [
      "waiting",
      async function* ({ call }) {
        yield init("sdk-1");
        await call("ask_question", { question: "Which?", options: [{ key: "a", label: "A" }, { key: "b", label: "B" }], recommendation: "a" });
        yield result();
      },
      "waiting",
    ],
  ];
  for (const [name, script, status] of ends) {
    it(`removes the directory of a turn that ends ${name}`, async () => {
      const { runner, fs, statusWrites, calls } = setup({ queue: [run({ kind: "scoping" })], script });
      await runner.claim();
      await runner.idle();
      expect(calls).toHaveLength(1);
      expect(statusWrites().at(-1)![1]).toMatchObject({ status });
      expect(fs.dirs(ROOT)).toEqual([]);
    });
  }

  it("removes the directory of a turn that the stop of the runner interrupts, and of a turn that the user stops", async () => {
    for (const how of ["runner", "user"] as const) {
      const started = deferred();
      const { fake, runner, fs } = setup({
        queue: [run({ kind: "dev" })],
        script: async function* ({ options }) {
          yield init("sdk-1");
          started.resolve();
          await new Promise((_, reject) => options.abortController!.signal.addEventListener("abort", () => reject(new Error("aborted"))));
        },
      });
      await runner.claim();
      await started.promise;
      expect(fs.dirs(ROOT)).toHaveLength(1);
      if (how === "runner") await runner.stop();
      else {
        fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "stop-run1", runId: "run1", refId: "run1", reason: "run-stopped" })]);
        await runner.poll();
        await runner.idle();
      }
      expect(fs.dirs(ROOT)).toEqual([]);
    }
  });

});

// Two runners of one checkout share the bundle root. Only the runner that holds the lease clears it.
describe("the clear of the bundle root", () => {
  const OTHER = { runner: "5d1f7c7e-8b0e-4f6e-b3a4-2d8f6a9c4b02", pid: 202 };
  // A runner with the bundle root and the file system of the test, on its own fake API.
  function runnerWith(fs: ReturnType<typeof memoryBundleFs>, lease: { runner: string; pid: number }, script: Script) {
    const { fake, client, lease: apiLease } = fakeClient();
    const q = fakeQuery(script);
    const runner = createRunner({ team: "WT", processes: fakeProcesses(), bundleFs: fs, bundleRoot: ROOT, lease, client, query: q.query, toolset: q.toolset, linear: fakeLinear(), github: fakeGitHub(), worktrees: fakeWorktrees(), pollMs: 5, log: () => {} });
    return { fake, runner, apiLease, calls: q.calls };
  }
  async function serveUntil(runner: ReturnType<typeof createRunner>, done: () => void) {
    const stop = new AbortController();
    const serving = runner.serve(stop.signal);
    await vi.waitFor(done);
    stop.abort();
    await serving;
    await runner.stop();
  }

  it("a runner that waits for the lease does not remove the directory of a turn of the holder, and a runner that then holds the lease clears the root before its first load", async () => {
    const fs = memoryBundleFs();
    // Runner A holds a turn open.
    const started = deferred();
    const release = deferred();
    const a = runnerWith(fs, TEST_LEASE, async function* () {
      yield init("sdk-1");
      started.resolve();
      await release.promise;
      yield result();
    });
    a.fake.runs.claim.mockResolvedValueOnce(run({ kind: "scoping" }));
    await a.runner.claim();
    await started.promise;
    const dirA = a.calls[0]!.options.plugins![0]!.path.slice(ROOT.length + 1);
    await fs.write(`${ROOT}/old-run-t1/scripts/x`, "old", 0o755);
    const filesA = [...fs.files.keys()].filter((path) => path.startsWith(`${ROOT}/${dirA}/`));
    expect(filesA.length).toBeGreaterThan(0);

    // Runner B waits for the lease that A holds, and ticks.
    const b = runnerWith(fs, OTHER, async function* () {});
    b.apiLease.holder = { ...TEST_LEASE, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    await serveUntil(b.runner, () => expect(b.fake.runner.lease.mock.calls.length).toBeGreaterThanOrEqual(2));
    await settled();
    expect(fs.dirs(ROOT).sort()).toEqual([dirA, "old-run-t1"].sort());
    for (const path of filesA) expect(fs.files.has(path)).toBe(true);
    release.resolve();
    await a.runner.idle();

    // Runner C holds the lease: the dirs of the earlier runners are gone before its first load.
    await fs.write(`${ROOT}/${dirA}/docs/x.md`, "left", 0o644);
    const seen: string[][] = [];
    const c = runnerWith(fs, OTHER, async function* () {
      seen.push(fs.dirs(ROOT));
      yield init("sdk-1");
      yield result();
    });
    c.fake.runs.claim.mockResolvedValueOnce(run({ kind: "scoping" }));
    await serveUntil(c.runner, () => expect(c.calls).toHaveLength(1));
    const dirC = c.calls[0]!.options.plugins![0]!.path.slice(ROOT.length + 1);
    expect(seen).toEqual([[dirC]]);
    expect(fs.dirs(ROOT)).toEqual([]);
  });

  it("the first load waits for the clear: a list of the root that ends after the load started does not remove the directory of the turn", async () => {
    const fs = memoryBundleFs();
    await fs.write(`${ROOT}/old-run-t1/docs/skills/adr/SKILL.md`, "old", 0o644);
    const listed = deferred();
    const list = fs.list;
    // The list reads the root when it ends.
    fs.list = async (dir) => {
      await listed.promise;
      return list(dir);
    };
    const seen: string[][] = [];
    const { fake, runner, calls } = runnerWith(fs, TEST_LEASE, async function* () {
      seen.push(fs.dirs(ROOT));
      yield init("sdk-1");
      yield result();
    });
    fake.runs.claim.mockResolvedValueOnce(run({ kind: "scoping" }));
    const claiming = runner.claim();
    await vi.waitFor(() => expect(fake.teams.bundle).toHaveBeenCalled());
    await settled();
    listed.resolve();
    await claiming;
    await runner.idle();
    const dir = calls[0]!.options.plugins![0]!.path.slice(ROOT.length + 1);
    expect(seen).toEqual([[dir]]);
  });

  it("removes nothing when the runner is built", async () => {
    const fs = memoryBundleFs();
    await fs.write(`${ROOT}/old-run-t1/docs/skills/adr/SKILL.md`, "old", 0o644);
    runnerWith(fs, TEST_LEASE, async function* () {});
    await settled();
    expect(fs.dirs(ROOT)).toEqual(["old-run-t1"]);
  });
});

describe("bundleRootFor", () => {
  it("gives one root for each checkout, under the OS temp directory", () => {
    expect(bundleRootFor("/workspace/repos/a")).toBe(bundleRootFor("/workspace/repos/a"));
    expect(bundleRootFor("/workspace/repos/a")).not.toBe(bundleRootFor("/workspace/repos/b"));
    expect(bundleRootFor("/workspace/repos/a")).toMatch(new RegExp(`^${tmpdir()}/watchtower-bundles/[0-9a-f]{12}$`));
  });
});

// The bundle on the node file system.
describe("repoSkillsOf on disk", () => {
  it("names each skill directory and each command of the checkout, with : for each directory of a command", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "wt-repo-skills-"));
    try {
      mkdirSync(join(cwd, ".claude/skills/adr"), { recursive: true });
      writeFileSync(join(cwd, ".claude/skills/adr/SKILL.md"), "x");
      mkdirSync(join(cwd, ".claude/commands/a/b"), { recursive: true });
      writeFileSync(join(cwd, ".claude/commands/top.md"), "x");
      writeFileSync(join(cwd, ".claude/commands/a/b/deep.md"), "x");
      writeFileSync(join(cwd, ".claude/commands/notes.txt"), "x");
      expect(await repoSkillsOf(cwd, nodeBundleFs)).toEqual(["a:b:deep", "adr", "top"]);
      expect(await repoSkillsOf(join(cwd, "none"), nodeBundleFs)).toEqual([]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("createBundles on disk", () => {
  // Only the tests that use the disk set root. A run of one other test leaves it undefined.
  let root: string | undefined;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it("writes each file with its mode and the manifest, removes the directory, and clears the root before the first load", async () => {
    root = mkdtempSync(join(tmpdir(), "wt-bundle-test-"));
    mkdirSync(join(root, "left-over", "docs"), { recursive: true });
    writeFileSync(join(root, "left-over", "docs", "x.md"), "old");
    const { client, fake } = fakeClient();
    fake.teams.bundle.mockResolvedValueOnce(
      bundleVersion({ files: [...BUNDLE_FILES, { path: ".claude-plugin/plugin.json", content: "{}", executable: false }] }),
    );
    const bundles = createBundles({ client, team: "WT", root, log: () => {} });
    const turn = await bundles.load("run1");
    expect(readdirSync(root)).toEqual([turn.dir.slice(root.length + 1)]);
    expect(turn.skills).toEqual(["answer-pr", "grill-pr", "grill-pr-review", "handoff-pr", "proof-pr"]);
    expect(statSync(join(turn.dir, "scripts/open-threads")).mode & 0o777).toBe(0o755);
    expect(statSync(join(turn.dir, "docs/skills/grill-pr/SKILL.md")).mode & 0o777).toBe(0o644);
    expect(readFileSync(join(turn.dir, ".claude-plugin/plugin.json"), "utf8")).toBe('{"name":"wt","skills":"./docs/skills/"}\n');
    await turn.remove();
    expect(existsSync(turn.dir)).toBe(false);
    expect(readdirSync(root)).toEqual([]);
  });

  it("names a skill by its directory as Claude Code does, with \"-\" for each character that is not a letter, a digit, \"_\" or \"-\"", () => {
    const skill = (dir: string, name: string) => ({ path: `docs/skills/${dir}/SKILL.md`, content: `---\nname: ${name}\n---\n` });
    // The names of the frontmatter differ from the directories: Claude Code does not use them.
    expect(skillsOf([skill("My Skill", "My Skill"), skill("adr", "wt:adr"), skill("x.y", "x.y"), skill("p(q)", "p(q)"), skill("plain", "other")])).toEqual([
      "My-Skill",
      "adr",
      "p-q-",
      "plain",
      "x-y",
    ]);
  });

  it("gives the skill names of the skill directories of the version", () => {
    expect(
      skillsOf([
        { path: "docs/skills/adr/SKILL.md" },
        { path: "docs/skills/adr/template.md" },
        { path: "docs/skills/notes/README.md" },
        { path: "docs/skills/a/b/SKILL.md" },
        { path: "docs/agents/review-lens.md" },
      ]),
    ).toEqual(["adr"]);
  });
});
