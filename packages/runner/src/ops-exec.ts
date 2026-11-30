import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

// The result of a command: its exit code, and its stdout and stderr in the order that they came. stdout and stderr:
// each stream on its own, for a caller that parses stdout. A fake exec can give only output. killed: after a timeout,
// true when the command still ran at the SIGKILL of the timeout, false when it exited on the SIGTERM. pid: after a
// timeout, the pid of the command. None with no timeout.
export type ExecResult = { exitCode: number; output: string; stdout?: string; stderr?: string; killed?: boolean; pid?: number };
// timeout: the most milliseconds that the command runs. After it, the command is killed and the result is not 0.
// An abort of the signal kills the process group of the command, and the result settles at once. With inSession, the
// command stays in the session of the caller, and an abort kills it as the timeout does: see StreamsOptions. whole: the
// result keeps all of the output, for a caller that parses it. Without it, the result can keep only the end of the
// output.
export type Exec = (
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal; whole?: boolean; inSession?: boolean; killGrace?: number },
) => Promise<ExecResult>;

// The most characters of output that a result keeps: the end of the output.
export const OUTPUT_TAIL = 4000;
// The most characters of output that spawnExec keeps without whole: the end of the output.
export const EXEC_OUTPUT_MAX = 4 * OUTPUT_TAIL;
// The most time that a command of spawnExec has to exit after the SIGTERM of its timeout. After it, the command
// gets SIGKILL.
export const KILL_GRACE_MS = 2_000;

export function tail(text: string, max = OUTPUT_TAIL): string {
  return text.length > max ? `…${text.slice(-(max - 1))}` : text;
}

// The text that a parsed read parses: stdout, without a warning of stderr. A fake exec with no stdout gives output.
export function stdoutOf(read: ExecResult): string {
  return read.stdout ?? read.output;
}

// The options of each command of the supervisor in the checkout.
export type ExecOptions = { cwd: string; env: NodeJS.ProcessEnv };

// The output of a run of steps: each command, its output, and each line of the supervisor, in order. warned: for a
// parsed git read that exits 0 with a warning on stderr, its command line and the warning go in the output. line: the
// command line after "git".
export type Transcript = { add: (text: string) => void; text: () => string; warned: (line: string) => (read: ExecResult) => void };

export function transcript(): Transcript {
  let output = "";
  const add = (text: string) => {
    output += text;
  };
  return {
    add,
    text: () => output,
    warned: (line) => (read) => {
      if (read.exitCode === 0 && read.stderr) add(`$ git ${line}\n${read.stderr}${read.stderr.endsWith("\n") ? "" : "\n"}`);
    },
  };
}

// The child processes of a command, at each depth, as /proc gives them. Each pid has its start time (field 22 of
// /proc/<pid>/stat), so that a signal does not go to a new process with a reused pid. Without /proc, the tree is
// empty.
type Tree = Map<number, string>;

export function startTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

function childPids(pid: number): number[] {
  try {
    return readdirSync(`/proc/${pid}/task`).flatMap((tid) =>
      readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").split(" ").filter(Boolean).map(Number),
    );
  } catch {
    return [];
  }
}

// Adds each pid and its child processes, at each depth, to tree. A pid that is not alive, or that has a start time
// that is not its start time in tree, is not added.
function collect(tree: Tree, pids: number[]): Tree {
  const queue = [...pids];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    const start = startTime(pid);
    if (start === null || (tree.has(pid) && tree.get(pid) !== start)) continue;
    tree.set(pid, start);
    queue.push(...childPids(pid).filter((c) => !tree.has(c)));
  }
  return tree;
}

// Sends the signal to each process of the tree that still has its start time. A pid that is not a positive integer
// would signal a process group. An error of the kill is not thrown: it comes from a timer, and it would stop the
// supervisor. ESRCH: the process is gone.
function signalTree(tree: Tree, sig: NodeJS.Signals): void {
  for (const [pid, start] of tree) {
    if (!Number.isInteger(pid) || pid <= 0 || startTime(pid) !== start) continue;
    try {
      process.kill(pid, sig);
    } catch {
      // The process is gone.
    }
  }
}

// Runs a command with no shell, and keeps the end of its output, or all of it with whole. A command that does not
// start exits 127. A command that runs longer than its timeout gets SIGTERM, as with the timeout of execFile: git
// then removes its lock files before it exits. Each signal of a timeout goes to the command and to its child processes: a helper of git,
// as git-remote-https or ssh, then stops with git. KILL_GRACE_MS after SIGTERM, each of these processes that did
// not exit gets SIGKILL, also when the command exited: a helper that does not exit on SIGTERM then stops too. With
// no signal, the command stays in the session of the caller: the stop of make supervisor waits for the session, and
// its SIGKILL goes to the session. The result of a timeout is exit 124 with a "timed out" line at the end. After a
// timeout, the result does not wait for close: a child process of the command can keep the pipes open.
// With a signal, the command runs in its own session and process group. An abort sends SIGTERM to the group, and
// the result settles at once with exit code 127 and the abort error. A child that keeps the pipes open does not keep
// this process alive. spawnStreams with inSession keeps the command in the session of the caller: see there.
// After a timeout, killed is true when the command still ran KILL_GRACE_MS after the SIGTERM, and got SIGKILL, and pid
// is the pid of the command. The result comes when the command exits after the SIGKILL, or KILL_GRACE_MS after the
// SIGKILL when it does not exit: only then can the command still run after the result.
export const spawnExec: Exec = (file, args, options) =>
  spawnStreams(file, args, options).then(({ exitCode, output, stdout, stderr, timedOut, killed, pid }) => ({
    exitCode,
    output,
    stdout,
    stderr,
    ...(timedOut ? { killed, ...(pid !== undefined ? { pid } : {}) } : {}),
  }));

// The result of spawnStreams: the result of spawnExec, with stdout and stderr always set, and timedOut when the
// timeout killed the command. killed: the command still ran at the SIGKILL of a kill, of the timeout or of an abort in
// the session of the caller. The line of a timeout or of an error is at the end of stderr too.
export type StreamsResult = ExecResult & { stdout: string; stderr: string; timedOut: boolean; killed: boolean };

// The options of spawnStreams. killGrace: the milliseconds from the SIGTERM to the SIGKILL, KILL_GRACE_MS by default.
// inSession: with a signal, the command stays in the session and the process group of the caller, so that a SIGKILL of
// that session reaches it. An abort then kills the command as the timeout does: SIGTERM to the command and to its child
// processes, SIGKILL killGrace later. The result settles when the command exits, with exit code 127 and the abort
// line: a command that does not exit on the SIGKILL gives it killGrace after the SIGKILL. A signal that aborted before
// the call starts no command.
// Limit: the kill reaches only the processes that are in the tree of the command in /proc (the children files of
// /proc/<pid>/task/*) at the SIGTERM. A process that left the tree before the SIGTERM does not get the kill: for
// example a process that a script starts with & before the script exits. Its new parent is not the command. It runs
// until the SIGKILL of the session of the caller, and that SIGKILL can come after the caller removed the cwd of the
// command. A process that starts its own session (setsid) also stays out of the SIGKILL of the session. A cgroup or a
// subreaper would close this gap. The test tools of the repo start no such process.
export type StreamsOptions = Parameters<Exec>[2] & { killGrace?: number; inSession?: boolean };

// spawnExec, with timedOut. Its timeout kills the command as the timeout of spawnExec does.
export const spawnStreams = (
  file: string,
  args: string[],
  { cwd, env, timeout, signal, whole = false, killGrace = KILL_GRACE_MS, inSession = false }: StreamsOptions,
) =>
  new Promise<StreamsResult>((resolve) => {
    let output = "";
    const streams = { stdout: "", stderr: "" };
    let timedOut = false;
    let killed = false;
    const cut = (text: string) => (whole ? text : text.slice(-EXEC_OUTPUT_MAX));
    const keep = (name: keyof typeof streams) => (text: string) => {
      output = cut(output + text);
      streams[name] = cut(streams[name] + text);
    };
    // The pid of the command. A signal that aborted before the call starts no command, and leaves no pid.
    let pid: number | undefined;
    // A result with a last line on stderr: the line of a timeout or of an error.
    const ended = (exitCode: number, line = ""): StreamsResult => ({
      exitCode,
      output: `${output}${line}`,
      stdout: streams.stdout,
      stderr: `${streams.stderr}${line}`,
      timedOut,
      killed,
      ...(pid !== undefined ? { pid } : {}),
    });
    const abortLine = "The operation was aborted\n";
    if (inSession && signal?.aborted) return resolve(ended(127, abortLine));
    // True after an abort of the signal in the session of the caller.
    let aborted = false;
    const child = spawn(file, args, { cwd, env, detached: signal !== undefined && !inSession, stdio: ["ignore", "pipe", "pipe"] });
    pid = child.pid;
    // The child processes of the command that get the signals of the timeout. The command gets them from
    // child.kill: after the command exits, child.kill sends nothing, also when its pid is reused.
    const tree: Tree = new Map();
    const running = () => child.exitCode === null && child.signalCode === null && child.pid !== undefined;
    const signalAll = (sig: NodeJS.Signals) => {
      collect(tree, [...tree.keys(), ...(running() ? childPids(child.pid!) : [])]);
      child.kill(sig);
      signalTree(tree, sig);
    };
    // The SIGKILL of a kill stays: a child process of the command can run after the command exits.
    const done = (result: StreamsResult) => {
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    // The result of a kill: of the timeout, or of an abort in the session of the caller.
    const killResult = () => {
      child.stdout.destroy();
      child.stderr.destroy();
      done(aborted ? ended(127, abortLine) : ended(124, `${[file, ...args].join(" ")} timed out after ${timeout! / 1000} s\n`));
    };
    const kill = () => {
      signalAll("SIGTERM");
      setTimeout(() => {
        // signalAll reads the tree again: a process that started after the SIGTERM gets SIGKILL too. killed: the
        // command did not exit on the SIGTERM. A child process that did not exit does not count.
        killed = running();
        signalAll("SIGKILL");
        // The exit of the command gives the result: then the command is gone, not only signaled. A command that
        // did not exit on the SIGKILL killGrace later, as in an uninterruptible wait of the kernel, gives it then.
        if (killed) setTimeout(killResult, killGrace).unref();
        else killResult();
      }, killGrace);
    };
    const timer = timeout
      ? setTimeout(() => {
          timedOut = true;
          kill();
        }, timeout)
      : null;
    // The decoder of each stream keeps the bytes of a character that the end of a chunk cuts, for the next chunk.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", keep("stdout"));
    child.stderr.on("data", keep("stderr"));
    child.on("error", (err) => done(ended(127, `${err.message}\n`)));
    child.on("exit", () => {
      if (timedOut || aborted) killResult();
    });
    child.on("close", (code, killSignal) => done(ended(code ?? (killSignal ? 128 : 1))));
    const abort = () => {
      if (inSession) {
        // A timeout that killed the command already gives the result.
        if (timedOut || aborted) return;
        aborted = true;
        if (timer) clearTimeout(timer);
        kill();
        return;
      }
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
      } catch {
        // ESRCH: the group has exited.
      }
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      done(ended(127, abortLine));
    };
    if (signal?.aborted) abort();
    else if (signal) {
      signal.addEventListener("abort", abort, { once: true });
      child.on("close", () => signal.removeEventListener("abort", abort));
    }
  });
