import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { OpsAction, RunStackService } from "@watchtower/contract";
import { vi } from "vitest";
import { createOpsTools, type OpsToolContext, type OpsToolset } from "../src/ops-tools.ts";
import { CHANGED_READ, CONFLICTS_READ, createOps, INDEX_LOCK_READ, MERGE_TREE_READ, ORIGIN_READ, REFRESH as REFRESH_ARGS, RESET_MERGE as RESET_MERGE_ARGS, RESTORE as RESTORE_ARGS, type Exec, type ExecResult, FILES_READ, MERGE_BASE_READ, SERVICES, spawnExec, STATUS_READ, UNTRACKED_READ } from "../src/ops.ts";
import { readOrigin } from "../src/repos.ts";
import { fakeClient, run } from "./fakes.ts";

// The command lines of the file lists of git: the changed tracked files, the files with a conflict, and the start of
// the diff of two revisions, which the two revisions follow.
export const STATUS = `git ${STATUS_READ.join(" ")}`;
export const CONFLICTS = `git ${CONFLICTS_READ.join(" ")}`;
export const DIFF = `git ${FILES_READ.join(" ")}`;
// The read of the newest commit that both HEAD and origin/main have: the end of the range of the main line of a
// release.
export const MERGE_BASE = `git ${MERGE_BASE_READ.join(" ")}`;
// The read of the paths that origin/main adds, before the merge step, and the start of the read of the untracked
// files among the paths that follow it. ADDED is the literal command: the fake answers only a read with
// --no-renames, so a read with rename detection gets no added paths.
export const ADDED = "git -c core.quotePath=false diff --name-only -z --no-renames --diff-filter=A HEAD origin/main";
export const UNTRACKED = `git ${UNTRACKED_READ.join(" ")}`;
// The read of the paths that the merge changes, before the merge step.
export const CHANGED = `git ${CHANGED_READ.join(" ")}`;
// The start of the restore of tracked files to HEAD after a failed merge, which the paths follow.
export const RESTORE = `git ${RESTORE_ARGS.join(" ")}`;
// The check of the merge with git merge-tree before the merge step with local commits, the refresh of the index before
// git merge --abort, and the fallback after a failed abort (ADR 0041).
export const MERGE_TREE = `git ${MERGE_TREE_READ.join(" ")}`;
export const REFRESH = `git ${REFRESH_ARGS.join(" ")}`;
export const RESET_MERGE = `git ${RESET_MERGE_ARGS.join(" ")}`;
// The read of the path of the index lock. The fake gives .git/index.lock, as git does in a checkout that is not a
// worktree.
export const LOCK_PATH = `git ${INDEX_LOCK_READ.join(" ")}`;
// The read of the sha of origin/main before the check of a release with local commits (ADR 0041). The fake gives b…b,
// the head of a fast-forward.
export const ORIGIN = `git ${ORIGIN_READ.join(" ")}`;

export const HEALTHY: RunStackService[] = SERVICES.map((name) => ({
  name,
  state: "running",
  health: name === "watchtower-browser" ? null : "healthy",
}));

// The checkout and the stack as a fake exec gives them. merge moves head to origin/main when the checkout is behind:
// a fast-forward, or with ahead a merge commit. The push of main sets ahead to 0.
export type ExecState = {
  branch: string;
  changed: string[];
  ahead: number;
  behind: number;
  head: string;
  // The files of the diff of the fast-forward: DIFF <head before the merge> <head after it>.
  files: string[];
  // The files of each other diff, by its range "<from>..<to>", with HEAD as the sha of head. A range that is in
  // neither fails as an unknown revision.
  diffs: Record<string, string[]>;
  services: RunStackService[];
  // The result of a command line that fails, by its line.
  fail: Record<string, ExecResult>;
  // The URL of origin, and the output of the git log of the main line of a release.
  origin: string;
  log: string;
  // The state that git fetch origin main gives, as origin/main moves: for example ahead 0 after the fetch.
  fetched: Partial<Omit<ExecState, "fetched" | "fail">>;
  // The files with a conflict of git merge --no-edit origin/main. With files, the merge exits 1 and leaves a merge in
  // progress.
  conflicts: string[];
  // The files with a conflict that MERGE_TREE gives: with files, it exits 1. Null gives conflicts. An empty list for a
  // merge with conflicts is a merge that fails all the same, after a check with no conflict.
  checkConflicts: string[] | null;
  // True while a merge is in progress: MERGE_HEAD exists. git merge --abort ends it.
  mergeInProgress: boolean;
  // The env of each git push origin main.
  pushEnv: NodeJS.ProcessEnv[];
  // The sha that git merge-base HEAD origin/main gives. Null gives head: origin/main has HEAD.
  mergeBase: string | null;
  // The paths that origin/main adds to HEAD, as ADDED gives them.
  added: string[];
  // The tracked paths: UNTRACKED gives each path that follows it and is not in this list.
  tracked: string[];
  // The files that a merge step of fail writes into the cwd before it fails, and the head after it. Null: head stays.
  failWrites: string[];
  failHead: string | null;
  // The tracked files that a merge step of fail leaves changed: it adds them to changed. CHANGED gives them, with
  // added, as the paths of the merge.
  failChanges: string[];
  // True: a merge step of fail with killed: true leaves the index lock at .git/index.lock in the cwd, as a git that got
  // SIGKILL does. A git that exits on SIGTERM removes its lock. While the lock exists, a merge step, git merge --abort
  // and git restore fail on it, as in git.
  failLock: boolean;
  // The count of the restores of git restore that fail before one passes. A restore that passes takes its paths
  // out of changed.
  restoreFails: number;
  // The tracked files that each git restore leaves changed: the restore exits 1 on them.
  restoreStuck: string[];
  // Each pause and unpause of docker compose, as "pause <service>" or "unpause <service>".
  composeLog: string[];
  // A warning on stderr, by a command line or by the start of one that arguments follow: the command gives its
  // result with the warning on stderr, its result on stdout, and both in output.
  warnings: Record<string, string>;
};

// A stand-in for the commands. It records each command line with its cwd and env.
export function fakeExec(over: Partial<ExecState> = {}) {
  const state: ExecState = {
    branch: "main",
    changed: [],
    ahead: 0,
    behind: 2,
    head: "a".repeat(40),
    files: ["packages/api/src/app.ts"],
    diffs: {},
    services: HEALTHY,
    fail: {},
    origin: "git@github.com:buzdyk/watchtower.git",
    log: "",
    fetched: {},
    conflicts: [],
    checkConflicts: null,
    mergeInProgress: false,
    pushEnv: [],
    mergeBase: null,
    added: [],
    tracked: [],
    failWrites: [],
    failHead: null,
    failChanges: [],
    failLock: false,
    restoreFails: 0,
    restoreStuck: [],
    composeLog: [],
    warnings: {},
    ...over,
  };
  const calls: { line: string; cwd: string; env: NodeJS.ProcessEnv }[] = [];
  // The range of the merge, after a merge that moved head.
  let fastForward: string | null = null;
  // The count of the merge commits of git merge --no-edit origin/main.
  let merges = 0;
  // The output of the last git merge --abort of fail. git merge --abort runs git reset --merge itself, so a later
  // git reset --merge fails on the same stale entry ("not uptodate").
  let abortFailure: string | null = null;
  const out = (output: string): ExecResult => ({ exitCode: 0, output });
  const exec = vi.fn<Exec>(async (file, args, options) => {
    const line = [file, ...args].join(" ");
    calls.push({ line, cwd: options.cwd, env: options.env });
    const result = await answer(file, args, options);
    const warning = Object.entries(state.warnings).find(([key]) => line === key || line.startsWith(`${key} `))?.[1];
    return warning === undefined ? result : { ...result, output: `${warning}${result.output}`, stdout: result.output, stderr: warning };
  });
  const answer: Exec = async (file, args, { cwd, env }) => {
    const line = [file, ...args].join(" ");
    if (line === "git push origin main") state.pushEnv.push(env);
    const failed = state.fail[line];
    const lockFile = join(cwd, ".git", "index.lock");
    const merge = line === "git merge --ff-only origin/main" || line === "git merge --no-edit origin/main";
    // git cannot take the lock of the index, so the merge does not start.
    if ((merge || line === REFRESH || line === "git merge --abort" || line === RESET_MERGE || line.startsWith(`${RESTORE} `)) && existsSync(lockFile)) {
      return { exitCode: 128, output: `fatal: Unable to create '${lockFile}': File exists.\n` };
    }
    if (failed && merge) {
      for (const f of state.failWrites) {
        await mkdir(dirname(join(cwd, f)), { recursive: true });
        await writeFile(join(cwd, f), "from origin/main\n");
      }
      if (state.failHead) state.head = state.failHead;
      state.changed = [...state.changed, ...state.failChanges.filter((f) => !state.changed.includes(f))];
      if (state.failLock && failed.killed) {
        await mkdir(join(cwd, ".git"), { recursive: true });
        await writeFile(join(cwd, ".git", "index.lock"), "");
      }
    }
    if (failed && line === "git merge --abort") abortFailure = failed.output;
    if (failed) return failed;
    if (line === "git rev-parse --abbrev-ref HEAD") return out(`${state.branch}\n`);
    if (line === STATUS) return out(state.changed.map((f) => ` M ${f}\0`).join(""));
    if (line === "git rev-list --left-right --count HEAD...origin/main") return out(`${state.ahead}\t${state.behind}\n`);
    if (line === "git rev-parse HEAD") return out(`${state.head}\n`);
    if (line === LOCK_PATH) return out(".git/index.lock\n");
    if (line === ORIGIN) return out(`${"b".repeat(40)}\n`);
    if (line === "git fetch origin main") {
      Object.assign(state, state.fetched);
      return out("");
    }
    if (line === "git merge --ff-only origin/main") {
      if (state.behind === 0) return out("Already up to date.\n");
      fastForward = `${state.head}..${"b".repeat(40)}`;
      state.head = "b".repeat(40);
      state.behind = 0;
      return out("Fast-forward\n");
    }
    if (line === "git merge --no-edit origin/main") {
      if (state.conflicts.length) {
        state.mergeInProgress = true;
        state.changed = [...state.changed, ...state.failChanges.filter((f) => !state.changed.includes(f))];
        return { exitCode: 1, output: `${state.conflicts.map((f) => `CONFLICT (content): Merge conflict in ${f}\n`).join("")}Automatic merge failed; fix conflicts and then commit the result.\n` };
      }
      if (state.behind === 0) return out("Already up to date.\n");
      // The first merge commit is d…d. Each later merge commit has its count at the end, so that it is a new sha.
      const commit = merges++ === 0 ? "d".repeat(40) : String(merges).padStart(40, "d");
      fastForward = `${state.head}..${commit}`;
      state.head = commit;
      state.ahead += 1;
      state.behind = 0;
      return out("Merge made by the 'ort' strategy.\n");
    }
    if (line === "git rev-parse -q --verify MERGE_HEAD") return state.mergeInProgress ? out(`${"e".repeat(40)}\n`) : { exitCode: 1, output: "" };
    if (line === CONFLICTS) return out(state.conflicts.map((f) => `${f}\0`).join(""));
    if (line === MERGE_TREE) {
      const files = state.checkConflicts ?? state.conflicts;
      return { exitCode: files.length ? 1 : 0, output: `${"f".repeat(40)}\0${files.map((f) => `${f}\0`).join("")}` };
    }
    if (line === REFRESH) {
      const unmerged = state.mergeInProgress ? state.conflicts : [];
      return { exitCode: unmerged.length ? 1 : 0, output: unmerged.map((f) => `${f}: needs merge\n`).join("") };
    }
    if (line === RESET_MERGE) {
      if (abortFailure && /not uptodate/.test(abortFailure)) return { exitCode: 128, output: abortFailure };
      state.mergeInProgress = false;
      return out("");
    }
    if (line === "git merge --abort") {
      if (!state.mergeInProgress) return { exitCode: 128, output: "fatal: There is no merge to abort (MERGE_HEAD missing).\n" };
      state.mergeInProgress = false;
      return out("");
    }
    if (line === "git push origin main") {
      state.ahead = 0;
      return out("To github.com:buzdyk/watchtower.git\n   aaaaaaa..ddddddd  main -> main\n");
    }
    if (line === "git remote get-url origin") return out(`${state.origin}\n`);
    if (line === MERGE_BASE) return out(`${state.mergeBase ?? state.head}\n`);
    if (line.startsWith("git log --date-order ")) return out(state.log);
    if (line === CHANGED) return out([...state.added, ...state.failChanges].map((f) => `${f}\0`).join(""));
    if (line.startsWith(`${RESTORE} `)) {
      if (state.restoreFails > 0) {
        state.restoreFails -= 1;
        return { exitCode: 1, output: `error: unable to unlink old '${args.at(-1)}': Permission denied\n` };
      }
      const paths = args.slice(RESTORE_ARGS.length);
      state.changed = state.changed.filter((f) => !paths.includes(f) || state.restoreStuck.includes(f));
      const stuck = paths.filter((f) => state.restoreStuck.includes(f));
      return stuck.length ? { exitCode: 1, output: stuck.map((f) => `error: unable to unlink old '${f}': Permission denied\n`).join("") } : out("");
    }
    if (line === ADDED) return out(state.added.map((f) => `${f}\0`).join(""));
    if (line.startsWith(`${UNTRACKED} `)) {
      return out(args.slice(UNTRACKED_READ.length).filter((f) => !state.tracked.includes(f)).map((f) => `${f}\0`).join(""));
    }
    if (line.startsWith(`${DIFF} `)) {
      const [from, to] = args.slice(FILES_READ.length);
      const range = `${from}..${to === "HEAD" ? state.head : to}`;
      const files = state.diffs[range] ?? (range === fastForward ? state.files : null);
      return files ? out(files.map((f) => `${f}\0`).join("")) : { exitCode: 128, output: `fatal: bad revision '${range}'\n` };
    }
    // The pause and the unpause of a watcher around the merge step.
    const paused = line.match(/^docker compose (?:-p \S+ )?(pause|unpause) (\S+)$/);
    if (paused) {
      state.composeLog.push(`${paused[1]} ${paused[2]}`);
      // As docker: the unpause of a container that is not paused fails.
      if (paused[1] === "unpause" && state.services.find((s) => s.name === paused[2])?.state !== "paused") {
        return { exitCode: 1, output: `Error response from daemon: Container 0123abcd is not paused\n` };
      }
      state.services = state.services.map((s) => (s.name === paused[2] ? { ...s, state: paused[1] === "pause" ? "paused" : "running" } : s));
      return out("");
    }
    if (line.startsWith("docker compose ")) {
      return out(state.services.map((s) => JSON.stringify({ Service: s.name, State: s.state, Health: s.health ?? "" })).join("\n"));
    }
    if (line === "make install" || line === "make runner" || line === "make up") return out(`${line}: ok\n`);
    // The bin of the runner package: the steps of runner in a project.
    if (line.startsWith("watchtower install ") || line === "watchtower runner") return out(`${line}: ok\n`);
    return { exitCode: 127, output: `fake exec: no command ${line}\n` };
  };
  return { exec, calls, state, lines: () => calls.map((c) => c.line) };
}

// The read commands of op_check and op_health. Each other command line is a command of an action.
export const READS = [
  "git rev-parse --abbrev-ref HEAD",
  STATUS,
  "git rev-list --left-right --count HEAD...origin/main",
  "git rev-parse HEAD",
  "git remote get-url origin",
  "git rev-parse -q --verify MERGE_HEAD",
  CONFLICTS,
  MERGE_BASE,
  LOCK_PATH,
  MERGE_TREE,
  ORIGIN,
];
// The removal of the scratch worktree of op_resolve with no scratch worktree and no branch (ADR 0041). The end of each
// release run waits for it.
export const isScratchRemoval = (line: string) => line === "git worktree prune" || line.startsWith("git rev-parse -q --verify refs/heads/release-merge-");
// The pause and the unpause of the watchers around the merge step.
export const isPause = (line: string) => /^docker compose (-p \S+ )?(pause|unpause) /.test(line);
export const isRead = (line: string) =>
  READS.includes(line) || isPause(line) || line === CHANGED || line.startsWith(`${DIFF} `) || line.startsWith(`${UNTRACKED} `) || line.startsWith("git log --date-order ") || line.startsWith("docker compose ps ");

// An exec for a git repo: real commands, and a stand-in for docker that records each docker command line and exits 0
// with no output. So a test of the pause of the watchers never pauses a stack of the host. inner: the exec of the
// other commands.
export function stubDocker(inner: Exec = spawnExec) {
  const docker: string[] = [];
  const exec = vi.fn<Exec>(async (file, args, options) => {
    if (file !== "docker") return inner(file, args, options);
    docker.push([file, ...args].join(" "));
    return { exitCode: 0, output: "" };
  });
  return { exec, docker };
}

export async function tempCheckout(): Promise<string> {
  return mkdtemp(join(tmpdir(), "ops-"));
}

// The ops tools of an ops run of the action of the supervisor of WT, on a fake client and a fake exec, with a clock that sleep moves.
// retryMs: the wait between two tries of a command of the cleanup.
// The last argument: the /proc of the scan for git processes, the pid of the supervisor, the checkout (cwd), a new
// temp directory when none, and the wait between two scans of /proc.
export async function opsSetup(
  action: OpsAction,
  over: Partial<ExecState> = {},
  context: Partial<OpsToolContext> = {},
  retryMs = 0,
  { cwd: checkout, ...opsOver }: { proc?: string; self?: number; cwd?: string; sleep?: (ms: number) => Promise<void> } = {},
) {
  const { fake, client, lease, drain } = fakeClient();
  const exec = fakeExec(over);
  const cwd = checkout ?? (await tempCheckout());
  // The stderr of the supervisor.
  const log = vi.fn<(line: string) => void>();
  const ops = createOps({ exec: exec.exec, cwd, env: { PATH: "/usr/bin", WATCHTOWER_RUN: "1", HOME: "/home/x" }, retryMs, log, origin: fakeOrigin(exec.exec), ...opsOver });
  const clock = { at: Date.parse("2026-10-28T10:00:00.000Z") };
  const r = run({ id: "ops1", watchId: "wops", issue: null, kind: "ops", opsAction: action });
  const make = () =>
    createOpsTools({
      client,
      probe: client,
      run: { ...r, opsAction: action },
      team: "WT",
      ops,
      now: () => clock.at,
      sleep: async (ms) => {
        clock.at += ms;
      },
      // The supervisor of make supervisor runs in the loop.
      inLoop: true,
      ...context,
    });
  const tools = make();
  return { fake, client, lease, drain, exec, cwd, clock, log, run: r, tools, make, call: (name: string, args = {}) => callTool(tools, name, args) };
}

export type ToolAnswer = { error: boolean; text: string; json: any };

export async function callTool(tools: OpsToolset, name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> {
  const t = tools.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  const res = await t.handler(args, {});
  const text = (res.content[0] as { text: string }).text;
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { error: res.isError === true, text, json };
}

// The readOrigin of createOps on a fake exec: git remote get-url origin goes to exec, and gh repo view gives the name
// of the origin, as for a repo with no rename.
export function fakeOrigin(exec: Exec) {
  return (cwd: string) =>
    readOrigin(cwd, async (file, args, options) =>
      file === "gh" ? { stdout: `${args[2]}\n`, stderr: "" } : { stdout: (await exec(file, args, options)).output, stderr: "" },
    );
}
