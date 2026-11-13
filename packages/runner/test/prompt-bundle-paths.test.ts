import { readFileSync } from "node:fs";
import type { RunKind } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { PLUGIN } from "../src/bundle.ts";
import {
  OPS_RESTART_PROMPT,
  PROMPT_BUNDLE_PATHS,
  RESTART_PROMPT,
  USAGE_LIMIT_PROMPT,
  answerPrompt,
  checkSystemAppend,
  handoffPrompt,
  issuePrompt,
  mergePrompt,
  opsPrompt,
  opsSystemPrompt,
  systemAppend,
} from "../src/prompts.ts";
import { issue } from "./fakes.ts";

// Each bundle of a team must hold each file that a prompt names, also bundle light (WT-430).

const BUNDLE = "/bundle";
const KINDS: RunKind[] = ["scoping", "implementation", "review", "handoff", "merge", "answer", "chat", "ops", "check"];

// The text of each prompt, with and without a plugin directory.
function promptTexts(): string[] {
  return [
    ...[null, BUNDLE].flatMap((bundle) => [
      systemAppend(true, true, undefined, false, null, true, false, bundle),
      systemAppend(true, false, undefined, true, "WT-1", true, true, bundle),
      systemAppend(true, true, { pr: 12 }, false, null, true, false, bundle),
      systemAppend(true, true, { pr: 12, merge: true }, false, null, true, false, bundle),
      systemAppend(true, true, { pr: 12, answer: true }, false, null, true, false, bundle),
      checkSystemAppend(true, null, bundle),
      checkSystemAppend(true, 12, bundle),
    ]),
    ...KINDS.map((kind) => issuePrompt(kind, issue())),
    handoffPrompt(12),
    answerPrompt(12),
    mergePrompt(12, "main"),
    opsSystemPrompt(),
    ...(["runner", "pull", "up", "release"] as const).map(opsPrompt),
    RESTART_PROMPT,
    USAGE_LIMIT_PROMPT,
    OPS_RESTART_PROMPT,
  ];
}

// Each skill, docs/agents/ path and scripts/ path that the text names, as a path of the bundle.
function namedPaths(text: string, skill: RegExp): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(skill)) found.add(`docs/skills/${m[1]}/SKILL.md`);
  for (const m of text.matchAll(/docs\/skills\/[\w-]+\/SKILL\.md/g)) found.add(m[0]);
  for (const m of text.matchAll(/docs\/agents\/[\w.-]+\.md/g)) found.add(m[0]);
  for (const m of text.matchAll(/scripts\/\w[\w.-]*/g)) found.add(m[0].replace(/\.+$/, ""));
  return [...found].sort();
}

describe("PROMPT_BUNDLE_PATHS", () => {
  it("has each skill, docs/agents/ path and scripts/ path in the text of the prompts", () => {
    const named = namedPaths(promptTexts().join("\n"), new RegExp(`/${PLUGIN}:([\\w-]+)`, "g"));
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((path) => !PROMPT_BUNDLE_PATHS.includes(path))).toEqual([]);
  });

  it("has each skill, docs/agents/ path and scripts/ path in the source of the prompts, also of a branch that no text above takes", () => {
    const source = readFileSync(new URL("../src/prompts.ts", import.meta.url), "utf8");
    const named = namedPaths(source.replace(/^\s*\/\/.*$/gm, ""), /\/\$\{PLUGIN\}:([\w-]+)/g);
    expect(named.filter((path) => !PROMPT_BUNDLE_PATHS.includes(path))).toEqual([]);
  });

  it("has only paths that a prompt names", () => {
    const named = namedPaths(promptTexts().join("\n"), new RegExp(`/${PLUGIN}:([\\w-]+)`, "g"));
    expect([...PROMPT_BUNDLE_PATHS].sort()).toEqual(named);
  });
});
