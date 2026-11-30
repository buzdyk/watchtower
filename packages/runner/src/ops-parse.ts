import type { OpsFollowUp, ReleaseCommit, ReleasePr, RunStackService } from "@watchtower/contract";
import { tail } from "./ops-exec.ts";

// The follow-up of a pull from the files that it changed (ADR 0017). A change to the image or the
// dependencies of the stack takes effect after up. A change to the runner (and the contract that it loads)
// takes effect after runner: the pull installed the dependencies of the runner. up also starts the runner again. The
// runner settings are in the store (ADR 0036): no file of them gives a follow-up. The api and the web app reload the
// rest on their own.
export function pullFollowUp(files: string[]): OpsFollowUp | null {
  const up = (f: string) => {
    const base = f.split("/").at(-1)!;
    if (base === "package.json") return !f.startsWith("packages/runner/");
    if (base === "Dockerfile" || base.startsWith("Dockerfile.") || base.endsWith(".Dockerfile")) return true;
    // The api applies its migrations at its start.
    if (f.startsWith("packages/api/migrations/")) return true;
    return ["pnpm-lock.yaml", "pnpm-workspace.yaml", "compose.yaml"].includes(f) || f.split("/").includes("drizzle");
  };
  if (files.some(up)) return "up";
  const runner = (f: string) => f.startsWith("packages/runner/") || f.startsWith("packages/contract/");
  if (files.some(runner)) return "runner";
  return null;
}

// The supervisor loads the code of the runner package, the contract and their dependencies at its start, and tsx reads
// the tsconfig.json of the runner package and the tsconfig.base.json that it extends. The loop reads scripts/supervisor-loop again before it starts the supervisor
// again. A change to them takes effect after a new start of the supervisor: after a run that changes them and whose make
// install succeeds, the supervisor in the loop exits with SUPERVISOR_RESTART_EXIT, and the loop starts it again. The
// Makefile is not in the list: each make command reads it again.
export function changesSupervisor(files: string[]): boolean {
  return files.some(
    (f) =>
      f.startsWith("packages/runner/src/") ||
      f.startsWith("packages/contract/") ||
      ["packages/runner/package.json", "packages/runner/tsconfig.json", "tsconfig.base.json", "pnpm-lock.yaml", "scripts/supervisor-loop"].includes(f),
  );
}

// The subject of a merge commit of a GitHub PR. A squash commit does not count as a PR. The runner merges with
// gh pr merge --merge.
const MERGE_SUBJECT = /^Merge pull request #(\d+) from \S/;

// The PRs and the commits with no PR of a release, each oldest first.
export type MainLine = { prs: Omit<ReleasePr, "issue">[]; commits: ReleaseCommit[] };

// A full sha of git, as the Sha of the contract.
export const FULL_SHA = /^[0-9a-f]{40}$/;

// The text as one sentence: with a period at the end, but not a second one after the period of git output.
export const sentenceOf = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

// The format of the git log of mergedPrs: the sha, the parents, the subject and the body of each commit.
export const MAIN_LINE_FORMAT = "--format=%H%x1f%P%x1f%s%x1f%b%x1e";

// The main line of a git log --date-order --reverse with MAIN_LINE_FORMAT of prevSha..<the end of the range>
// (ADR 0023): the last entry is the end of the range. The walk follows first parents from the end of the range, and
// also each other parent of a merge that is not a PR merge. A PR merge goes in prs, with the first line of its body
// as the title (GitHub writes it there). A commit that is not a merge goes in commits. Throws on an entry with no
// full sha.
export function parseMainLine(log: string, repo: string): MainLine {
  const entries = log.split("\x1e").flatMap((entry) => {
    const text = entry.replace(/^\n+/, "");
    if (text === "") return [];
    const [sha = "", parents = "", subject = "", body = ""] = text.split("\x1f");
    const shas = [sha.trim(), ...parents.split(" ").filter(Boolean)];
    if (!shas.every((x) => FULL_SHA.test(x))) throw new Error(`git log gave an entry with no full sha: ${tail(`${sha} ${parents}`.trim(), 200)}`);
    const pr = MERGE_SUBJECT.exec(subject.trim());
    return [{ sha: shas[0]!, parents: shas.slice(1), subject: subject.trim(), body, pr: pr ? Number(pr[1]) : null }];
  });
  const bySha = new Map(entries.map((e) => [e.sha, e]));
  const onLine = new Set<string>();
  const starts = entries.length ? [entries.at(-1)!.sha] : [];
  while (starts.length) {
    for (let e = bySha.get(starts.pop()!); e && !onLine.has(e.sha); e = bySha.get(e.parents[0] ?? "")) {
      onLine.add(e.sha);
      if (e.pr === null) starts.push(...e.parents.slice(1));
    }
  }
  const line: MainLine = { prs: [], commits: [] };
  for (const e of entries) {
    if (!onLine.has(e.sha)) continue;
    if (e.pr !== null) {
      const title = e.body.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
      line.prs.push({ number: e.pr, title, url: `https://github.com/${repo}/pull/${e.pr}` });
    } else if (e.parents.length < 2) {
      line.commits.push({ sha: e.sha, subject: e.subject, url: `https://github.com/${repo}/commit/${e.sha}` });
    }
  }
  return line;
}

// owner/name of a GitHub remote URL (https, ssh or scp form), or null.
export function githubRepo(url: string): string | null {
  const match = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

// The JSON lines of the output of a docker compose command, the lines that start with { or [. The output has stderr
// too, so a warning of Docker, for example a config file that does not parse, is not JSON and does not go to the parse.
export function composeJson(output: string): string {
  return output
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{") || l.startsWith("["))
    .join("\n");
}

// The services of docker compose ps --format json: a JSON array, or one JSON object for each line.
export function parseComposePs(output: string): RunStackService[] {
  const text = composeJson(output);
  if (text === "") return [];
  const rows: unknown[] = text.startsWith("[") ? JSON.parse(text) : lines(text).map((l) => JSON.parse(l));
  return rows.map((row) => {
    const { Service, State, Health } = row as { Service?: unknown; State?: unknown; Health?: unknown };
    return {
      name: String(Service ?? ""),
      state: String(State || "unknown"),
      health: typeof Health === "string" && Health !== "" ? Health : null,
    };
  });
}

// The problem of a service, or null when it is running and healthy, or running with no healthcheck.
export function serviceProblem(s: RunStackService): string | null {
  if (s.state === "running" && (s.health === null || s.health === "healthy")) return null;
  return `${s.name} is ${s.state}${s.health ? ` (${s.health})` : ""}`;
}

// The stdout of git merge-tree --write-tree --name-only -z: the tree, NUL, each path with a conflict and a NUL, then one
// more NUL and the messages. Each message is the count of its paths, the paths, the type and the text, each with a
// NUL. Null when stdout does not start with a tree, as for git that exits 1 on a ref that it cannot read.
export function parseMergeTree(text: string): { conflicts: string[]; messages: string } | null {
  const fields = text.split("\0");
  if (!/^[0-9a-f]{40,64}$/.test(fields[0] ?? "")) return null;
  const end = fields.indexOf("", 1);
  const conflicts = fields.slice(1, end === -1 ? fields.length : end);
  let messages = "";
  for (let i = end + 1; end !== -1 && i < fields.length; ) {
    const count = Number(fields[i]);
    if (!Number.isInteger(count) || fields[i] === "") break;
    const text = fields[i + count + 2];
    if (text === undefined) break;
    messages += text.endsWith("\n") ? text : `${text}\n`;
    i += count + 3;
  }
  return { conflicts, messages };
}

// The paths of a list of git with -z: each path ends with NUL.
export function nulList(text: string): string[] {
  return text.split("\0").filter((f) => f !== "");
}

// The paths of git status --porcelain -z: each entry is "XY <path>" and ends with NUL. A rename or a copy (R or C in X
// or Y) has the path before the rename as one more field after it. That field is skipped: the list has the new path.
export function parseStatus(text: string): string[] {
  const fields = text.split("\0");
  const out: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]!;
    if (entry === "") continue;
    out.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2))) i++;
  }
  return out;
}

export function lines(text: string): string[] {
  return text.split("\n").map((l) => l.trimEnd()).filter((l) => l !== "");
}
