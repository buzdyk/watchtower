import { existsSync, readFileSync } from "node:fs";
import type { RunKind } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { ANSWER_SKILLS, HANDOFF_PR_SKILLS } from "../src/agent-turn.ts";
import { PLUGIN } from "../src/bundle.ts";
import { type Shape, handoffSkills } from "../src/handoff/blocks.ts";
import {
  CHECKOUT_PATHS,
  OPS_RESTART_PROMPT,
  PROJECT_RELEASE_RESTART_PROMPT,
  PROMPT_BUNDLE_PATHS,
  RESTART_PROMPT,
  USAGE_LIMIT_PROMPT,
  answerPrompt,
  checkSystemAppend,
  issuePrompt,
  mergePrompt,
  opsPrompt,
  opsSystemPrompt,
  systemAppend,
} from "../src/prompts.ts";
import { HANDOFF_CONFIG, issue } from "./fakes.ts";

// Each bundle of a team needs each file that a prompt names (WT-430).

const BUNDLE = "/bundle";
const KINDS: RunKind[] = ["scoping", "dev", "review", "handoff", "merge", "answer", "chat", "ops", "check"];
const SHAPES: Shape[] = [
  ...(["shots", "output"] as const).flatMap((proof) => (["full", "light"] as const).map((review) => ({ proof, review }))),
  { proof: "output", review: "skim" },
];
// A skill of the steps of a handoff run, /<name> in backticks: the bundle line makes it /${PLUGIN}:<name>.
const STEP_SKILL = /`\/([a-z][\w-]*)[`\s]/g;
// A skill with no backticks, as /proof-pr in a block or in the description of a tool. isRepoSkill drops a path or a
// regex of a source, such as /tmp or /g.
const BARE_SKILL = /(?<![\w/.:$<>{])\/([a-z][\w-]*)\b/g;
// The skills of the WT bundle, as the seed commit of the bundle has them (ADR 0034). make skills writes the files of the
// current bundle into the checkout, so the test does not read them: its result does not depend on the bundle version.
const REPO_SKILLS = ["adr", "answer-pr", "commit", "grill-pr", "grill-pr-review", "handoff-pr", "proof-pr"];
// A name of a skill of the repo. A bare match such as /tmp is a path, not a skill.
const isRepoSkill = (name: string) => REPO_SKILLS.includes(name);

// The text of each prompt, with and without a plugin directory.
function promptTexts(): string[] {
  return [
    ...[null, BUNDLE].flatMap((bundle) => [
      systemAppend(true, true, undefined, false, false, bundle),
      systemAppend(true, false, undefined, true, true, bundle),
      systemAppend(true, true, { pr: 12 }, false, false, bundle),
      systemAppend(true, true, { pr: 12, merge: true }, false, false, bundle),
      systemAppend(true, true, { pr: 12, answer: true }, false, false, bundle),
      ...SHAPES.map((shape) => systemAppend(true, true, { pr: 12, shape }, false, false, bundle)),
      checkSystemAppend(true, null, bundle, null, false),
      checkSystemAppend(true, 12, bundle, null, false),
    ]),
    ...KINDS.map((kind) => issuePrompt(kind, issue())),
    answerPrompt(12),
    mergePrompt(12, "main"),
    opsSystemPrompt(),
    ...(["runner", "pull", "up", "release"] as const).map((action) => opsPrompt(action)),
    opsPrompt("runner", "NS"),
    RESTART_PROMPT,
    USAGE_LIMIT_PROMPT,
    OPS_RESTART_PROMPT,
    PROJECT_RELEASE_RESTART_PROMPT,
  ];
}

// Each skill, docs/agents/ path and scripts/ path that the text names, as a path of the bundle. keep: the names of the
// skill matches to take. A path of CHECKOUT_PATHS is in the checkout, not in the bundle.
function namedPaths(text: string, skill: RegExp, keep: (name: string) => boolean = () => true): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(skill)) if (keep(m[1]!)) found.add(`docs/skills/${m[1]}/SKILL.md`);
  for (const m of text.matchAll(STEP_SKILL)) found.add(`docs/skills/${m[1]}/SKILL.md`);
  for (const m of text.matchAll(/docs\/skills\/[\w-]+\/SKILL\.md/g)) found.add(m[0]);
  for (const m of text.matchAll(/docs\/agents\/[\w.-]+\.md/g)) found.add(m[0]);
  for (const m of text.matchAll(/scripts\/\w[\w.-]*/g)) found.add(m[0].replace(/\.+$/, ""));
  return [...found].filter((path) => !CHECKOUT_PATHS.includes(path)).sort();
}

// The SKILL.md of each skill that the runner loads into a session: of the table of the test fixture for a shape, of
// /handoff-pr for a handoff run with no shape, and of /answer-pr.
function loadedPaths(): string[] {
  const skills = new Set([...SHAPES.flatMap((shape) => handoffSkills(shape, HANDOFF_CONFIG)), ...HANDOFF_PR_SKILLS, ...ANSWER_SKILLS]);
  return [...skills].map((name) => `docs/skills/${name}/SKILL.md`);
}

describe("PROMPT_BUNDLE_PATHS", () => {
  it("has each skill, docs/agents/ path and scripts/ path in the text of the prompts", () => {
    const named = namedPaths(promptTexts().join("\n"), new RegExp(`/${PLUGIN}:([\\w-]+)`, "g"));
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((path) => !PROMPT_BUNDLE_PATHS.includes(path))).toEqual([]);
  });

  // The handoff blocks are of the bundle version (ADR 0034): checkHandoffFiles checks the skills that they call.
  it("has each skill, docs/agents/ path and scripts/ path in the source of the prompts, of the answer tools and of the gate, also in a branch that promptTexts does not render", () => {
    const source = ["prompts.ts", "answer-tools.ts", "gate.ts"]
      .map((file) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"))
      .join("\n");
    const code = source.replace(/^\s*\/\/.*$/gm, "");
    const named = [
      ...namedPaths(code, /\/\$\{PLUGIN\}:([\w-]+)/g),
      ...namedPaths(code, BARE_SKILL, isRepoSkill),
    ];
    expect(named.filter((path) => !PROMPT_BUNDLE_PATHS.includes(path))).toEqual([]);
  });

  it("reads a skill with no backticks in the text of a block, and no path or and/or as a skill", () => {
    const text = "An agent runs /proof-pr 12. Fix and/or file it. Merge origin/main, write to /tmp and to <base>/docs.";
    expect(namedPaths(text, BARE_SKILL, isRepoSkill)).toEqual(["docs/skills/proof-pr/SKILL.md"]);
  });

  it("has the SKILL.md of each skill that the runner loads into a session", () => {
    expect(loadedPaths().filter((path) => !PROMPT_BUNDLE_PATHS.includes(path))).toEqual([]);
  });

  it("has only paths that the starter bundle of the repo has (bundles/starter/)", () => {
    const starter = new URL("../../../bundles/starter/", import.meta.url);
    expect(PROMPT_BUNDLE_PATHS.filter((path) => !existsSync(new URL(path, starter)))).toEqual([]);
  });

  // A text names a section of /answer-pr as §<number>: the source of the prompts and of the answer tools has each one.
  it("names only sections of /answer-pr that the skill of the starter bundle has as a heading", () => {
    const sections = ["prompts.ts", "answer-tools.ts"]
      .flatMap((file) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8").split("\n"))
      .filter((line) => line.includes(":answer-pr"))
      .flatMap((line) => [...line.matchAll(/§(\d+)/g)].map((m) => m[1]!));
    expect(sections.length).toBeGreaterThan(0);
    const skill = readFileSync(new URL("../../../bundles/starter/docs/skills/answer-pr/SKILL.md", import.meta.url), "utf8");
    const headings = [...skill.matchAll(/^## §(\d+) /gm)].map((m) => m[1]);
    expect([...new Set(sections)].filter((section) => !headings.includes(section))).toEqual([]);
  });

  it("has only paths that a prompt names, and the skills that the runner loads", () => {
    const named = namedPaths(promptTexts().join("\n"), new RegExp(`/${PLUGIN}:([\\w-]+)`, "g"));
    expect([...PROMPT_BUNDLE_PATHS].sort()).toEqual([...new Set([...named, ...loadedPaths()])].sort());
  });
});
