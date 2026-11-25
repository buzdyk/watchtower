#!/bin/bash
# Checks scripts/handoff-stats against a fixture api: the window, the rows for each shape and the row with no shape,
# the counts from the activity of each run, and the misses (answer runs after a handoff, extractions after the merge).
# With --buckets: the pLight and the pOutput tables, from the outcome of each run and the review rounds, and the tables
# of the review reasons and of the matched review paths. With --shapes: the tables of the shapes and of the size bands,
# from the usage of each run, the triage of the findings, the outcome, and the merges and reverts of a git fixture.
set -u
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
pid=
trap '[ -n "$pid" ] && kill "$pid" 2>/dev/null; rm -rf "$tmp"' EXIT
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

# The fixture api: GET routes only, each from the fixtures below. It prints its port, then serves.
cat >"$tmp/api.mjs" <<'EOF'
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";

const at = (day, hour, minute = 0) => new Date(Date.UTC(2026, 10, day, hour, minute)).toISOString();
const run = (id, watchId, kind, createdAt, more = {}) =>
  ({ id, watchId, kind, status: "done", createdAt, claimedAt: createdAt, handoffShape: null, sdkSessionId: "s", ...more });
// One shape for each pair of values, each with reasons that the pick of ADR 0031 can give.
const jev = (pOutput, pLight) => ({ model: "jev-latest@1.14.0", pOutput, pLight });
const shapes = {
  "output/light": { proof: "output", proofReason: "jev", review: "light", reviewReason: "jev", ...jev(0.9, 0.9) },
  "shots/full": { proof: "shots", proofReason: "user", review: "full", reviewReason: "user", model: null, pOutput: null, pLight: null },
  "shots/light": { proof: "shots", proofReason: "jev-unsure", review: "light", reviewReason: "jev", ...jev(0.5, 0.9) },
  "output/full": { proof: "output", proofReason: "jev", review: "full", reviewReason: "hold-path", ...jev(0.9, 0.9) },
};
const shape = (proof, review) => shapes[`${proof}/${review}`];
// The size rule gives skim at any pLight, with output proof.
const skim = { proof: "output", proofReason: "jev", review: "skim", reviewReason: "size", ...jev(0.9, 0.56) };
// Rule 4 gives full with the reason review-path and the paths that matched, whatever pLight is (WT-845). A shape with
// the threshold keys has the round cap of WT-921, as the runner writes it.
const reviewPath = (reviewPaths) => ({
  proof: "output", proofReason: "jev", review: "full", reviewReason: "review-path", ...jev(0.3, 0.3),
  outputThreshold: 0.3, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths, codeLines: 20, testLines: 10, maxRounds: 2,
});
// The merge rule gives skim with the reason merge to a run with a range, at any pLight (WT-1012).
const merge = {
  proof: "output", proofReason: "jev", review: "skim", reviewReason: "merge", ...jev(0.9, 0.2),
  outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: [], codeLines: 400, testLines: 0, maxRounds: 2,
  range: { from: "a".repeat(40), to: "b".repeat(40), commits: ["b".repeat(40)], files: ["src/a.ts"] },
};
// The outcome of a run (ADR 0031): the slice counts only in a full review, a shot-only count only in a shots proof.
// With no rounds argument, an outcome from before WT-921, with no rounds key.
const outcome = (sliceBlocking, sliceNonBlocking, regrillBlocking, proofDefects, shotOnlyDefects, rounds) =>
  ({ sliceBlocking, sliceNonBlocking, regrillBlocking, proofDefects, shotOnlyDefects, ...(rounds === undefined ? {} : { rounds }) });
const act = (kind, time, agent = null) => ({ kind, at: time, agent });

// w1: two handoffs with shapes, an answer run after each, and a merged PR. Between h1 and its answer run, a failed
//     handoff that the runner did not claim, and a failed handoff with no shape whose agent did not start. After the
//     answer run of h2, a failed answer run whose agent did not start.
// w2: a handoff from before the window, an answer after it, then a handoff from an api with no handoffShape field,
//     and a queued handoff. The PR is not merged.
// w3: a handoff with 1000 activities, the limit of the list.
// w4: a handoff with no activity, as a run older than the retention of the activity.
// w5: a handoff with a tool and a stop at the same time, then a wait. Then a new PR, and an answer run on it.
// w6: a handoff with a gap of 10 h and no stop before it. Then a new PR that merged, and an extraction after the merge.
// w7: a running handoff, before the pick of its shape.
// w8: a handoff with a gap of 2 h that starts before the end of the release of PR #386, then a gap of 10 h that starts
//     at that end.
// w9: a handoff after the merge of PR #386, with a gap of 1 h, then a gap of 2 h that starts at the end of r4. Then a
// wait of 5 h after a stop, and a gap of exactly 4 h.
const { handoffShape: _, ...noField } = run("h3", "w2", "handoff", at(5, 10));
const baseRuns = [
  run("h1", "w1", "handoff", at(3, 10), { handoffShape: shape("output", "light"), handoffOutcome: outcome(null, null, 1, 0, null) }),
  run("h8", "w1", "handoff", at(3, 12), { status: "failed", claimedAt: null }),
  run("h14", "w1", "handoff", at(3, 13), { status: "failed", sdkSessionId: null }),
  run("a1", "w1", "answer", at(3, 14)),
  run("h2", "w1", "handoff", at(4, 10), { handoffShape: shape("shots", "full"), handoffOutcome: outcome(1, 0, 1, 1, 1) }),
  run("a2", "w1", "answer", at(4, 14)),
  run("a5", "w1", "answer", at(4, 16), { status: "failed", sdkSessionId: null }),
  run("h5", "w2", "handoff", at(1, 10)),
  run("a3", "w2", "answer", at(2, 10)),
  noField,
  run("h4", "w2", "handoff", at(6, 10), { status: "queued", claimedAt: null }),
  run("h6", "w3", "handoff", at(5, 10)),
  run("i1", "w3", "dev", at(5, 9)),
  run("h11", "w4", "handoff", at(5, 10), { handoffShape: shape("output", "light") }),
  run("h7", "w5", "handoff", at(5, 10), { handoffShape: shape("shots", "light"), handoffOutcome: outcome(null, null, 0, 2, 1) }),
  run("h10", "w7", "handoff", at(5, 10), { status: "running" }),
  run("h9", "w6", "handoff", at(5, 10), { handoffShape: shape("output", "full"), handoffOutcome: outcome(2, 1, 0, 1, null) }),
  run("a4", "w5", "answer", at(5, 18)),
  run("h12", "w8", "handoff", at(5, 19)),
  run("h13", "w9", "handoff", at(11, 0)),
  // With the second argument buckets: a full run at the edge of a pOutput bucket, and a light run with probabilities of 1.
  // Then a full run with no outcome and a blocking review round, and a light run with no outcome and an answer run after
  // it: each counts only in no-outcome.
  ...(process.argv[3] === "buckets" ? [
    run("h15", "w10", "handoff", at(5, 10), {
      handoffShape: {
        proof: "shots", proofReason: "jev-unsure", review: "full", reviewReason: "jev-unsure", ...jev(0.85, 0.6),
        outputThreshold: 0.9, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: [], codeLines: 80, testLines: 40,
        maxRounds: 2,
      },
      handoffOutcome: outcome(0, 3, 2, 0, 0, 2),
    }),
    run("h16", "w11", "handoff", at(5, 10), {
      handoffShape: { ...shape("output", "light"), ...jev(1, 1) },
      handoffOutcome: outcome(null, null, 0, 0, null),
    }),
    run("h17", "w12", "handoff", at(5, 10), { handoffShape: shape("output", "full") }),
    run("h18", "w13", "handoff", at(5, 10), { handoffShape: shape("output", "light") }),
    run("a6", "w13", "answer", at(5, 14)),
    // Two skim runs (WT-825) in one pLight bucket: one with a re-grill blocker and an answer run after it.
    run("h19", "w14", "handoff", at(5, 10), { handoffShape: skim, handoffOutcome: outcome(null, null, 1, 0, null) }),
    run("a7", "w14", "answer", at(5, 14)),
    run("h20", "w15", "handoff", at(5, 10), { handoffShape: skim, handoffOutcome: outcome(null, null, 0, 0, null) }),
    // Two runs that rule 4 gave the full review with the reason review-path (WT-845), in buckets of their own, with no
    // outcome. Both matched tools.ts, and h21 also gate.ts.
    run("h21", "w16", "handoff", at(5, 10), { handoffShape: reviewPath(["packages/runner/src/gate.ts", "packages/runner/src/tools.ts"]) }),
    run("h22", "w17", "handoff", at(5, 10), { handoffShape: reviewPath(["packages/runner/src/tools.ts"]) }),
    // Two skim runs after a merge run with the reason merge (WT-1012): h23 with a Jev answer at a low pLight, in the
    // buckets +range, and h24 with no Jev answer, in no bucket.
    run("h23", "w18", "handoff", at(5, 10), { handoffShape: merge, handoffOutcome: outcome(null, null, 1, 0, null, 0) }),
    run("h24", "w19", "handoff", at(5, 10), {
      handoffShape: {
        ...merge, proof: "shots", proofReason: "no-jev", model: null, pOutput: null, pLight: null,
        outputThreshold: null, lightThreshold: null, skimMaxLines: null,
      },
      handoffOutcome: outcome(null, null, 0, 0, 0, 0),
    }),
  ] : []),
];
// With the second argument shapes (WT-877), only these runs. The PRs of the watches are in the git fixture of the test:
// #10 has 30 changed lines, #11 150, #12 300, #13 600, #14 10 (a squash), and #15 and #25 are not in the log. A commit reverts #11
// by its message, with the repo in an other letter case, and a merge of the branch revert-12-… reverts #12. #16 renames
// the file of #11, #17 adds a binary file, #21, #22 and #23 are on the edges of the bands, and #18 has 100 lines, which
// the branch of #19 reverts with git revert -m 1. The branch of #24 has a commit "follow-up (#10)" of 400 lines.
const usage = (costUsd) => ({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd, queries: 1 });
const light50 = { ...shape("output", "light"), skimMaxLines: 50 };
const skim50 = { ...skim, skimMaxLines: 50 };
const full50 = { proof: "shots", proofReason: "jev-unsure", review: "full", reviewReason: "jev-unsure", ...jev(0.5, 0.5), skimMaxLines: 50 };
const outFull50 = { ...full50, proof: "output", proofReason: "jev" };
const userFull = { ...shape("shots", "full"), skimMaxLines: null };
const shapeRuns = [
  // s0: no shape and no usage.
  run("s0", "w27", "handoff", at(5, 10)),
  // s16: an earlier full run on PR #10 of w20, before the merged handoff s1: it gets the band of the PR, ≤skim.
  run("s16", "w20", "handoff", at(5, 8), { handoffShape: full50, usage: usage(2) }),
  run("s1", "w20", "handoff", at(5, 10), { handoffShape: skim50, usage: usage(2), handoffOutcome: outcome(null, null, 1, 0, null) }),
  run("s2", "w21", "handoff", at(5, 10), { handoffShape: light50, usage: usage(4), handoffOutcome: outcome(null, null, 0, 0, null) }),
  run("s3", "w22", "handoff", at(5, 10), { handoffShape: full50, usage: usage(10), handoffOutcome: outcome(2, 0, 1, 0, 0) }),
  // s4: no usage and no outcome.
  run("s4", "w23", "handoff", at(5, 10), { handoffShape: full50, usage: null }),
  // s5: a shape with no size limit, on a PR of 10 lines: ≤200, not ≤skim.
  run("s5", "w24", "handoff", at(5, 10), { handoffShape: userFull, usage: usage(5), handoffOutcome: outcome(0, 0, 0, 0, null) }),
  // s17: an earlier handoff on PR #15 of w25, before the merged handoff s6. #15 is not in the log: the note counts both.
  run("s17", "w25", "handoff", at(5, 8), { handoffShape: light50, usage: usage(1) }),
  // s18: a handoff with no shape on PR #15: in no size band, and so not in the note.
  run("s18", "w25", "handoff", at(5, 9), { usage: usage(1) }),
  run("s6", "w25", "handoff", at(5, 10), { handoffShape: light50, usage: usage(3) }),
  // s19: the only handoff of w39, with no shape, merged on PR #25, which is not in the log: in no size band, but in the
  // note, because its row counts its reverts as 0.
  run("s19", "w39", "handoff", at(5, 10), { usage: usage(1) }),
  run("s7", "w26", "handoff", at(5, 10), { handoffShape: light50, usage: null }),
  run("sa", "w26", "answer", at(5, 14)),
  // 7 more light runs on open PRs: output/light has 12 runs, and unknown/light exactly 10.
  ...Array.from({ length: 7 }, (_, i) => run(`x${i}`, `wx${i}`, "handoff", at(5, 10), { handoffShape: light50, usage: usage(1) })),
  // s12: a merged PR #11 of an other repo, not the #11 of origin: unknown, and no revert.
  run("s12", "w31", "handoff", at(5, 10), { handoffShape: skim50, usage: usage(1) }),
  // s8: a light run that failed before the reviewer's seat, with usage and no review round, on a merged PR #10.
  run("s8", "w32", "handoff", at(5, 10), { status: "failed", handoffShape: light50, usage: usage(1) }),
  // s9: PR #16 renames the file of 150 lines of #11: a delete and an add, 300 lines, as the size rule counts them. As a
  // rename, git counts 0 lines.
  // s10: PR #17 adds only a binary file: not ≤skim, as the size rule, but ≤200 by its 0 text lines.
  run("s9", "w33", "handoff", at(5, 10), { handoffShape: skim50, usage: usage(1) }),
  run("s10", "w34", "handoff", at(5, 10), { handoffShape: skim50, usage: usage(1) }),
  // s11: PR #18 of 100 lines, which a git revert -m 1 of its merge on the branch of PR #19 reverts.
  run("s11", "w35", "handoff", at(5, 10), { handoffShape: shape("output", "full"), usage: usage(1) }),
  // On the edges of the bands: PR #21 of 50 lines on a limit of 50 is ≤skim, #22 of 200 lines ≤200, #23 of 500 lines
  // ≤500.
  run("s13", "w36", "handoff", at(5, 10), { handoffShape: skim50, usage: usage(1) }),
  run("s14", "w37", "handoff", at(5, 10), { handoffShape: outFull50, usage: usage(1) }),
  run("s15", "w38", "handoff", at(5, 10), { handoffShape: outFull50, usage: usage(1) }),
];
// With the second argument range (WT-895), only these runs: a run with a range on the merged PR #10, a run with a range
// of another shape, and a run of the first shape with no range.
const range = { from: "a".repeat(40), to: "b".repeat(40), commits: ["b".repeat(40)], files: ["a.ts"] };
// The code lines of jevLight are over the limit of 50, so the size rule gives no skim: 100, as the PR #18 of g4.
// jevSkim has 30, as the PR #10 of g1.
const jevLight = {
  proof: "output", proofReason: "jev", review: "light", reviewReason: "jev", ...jev(0.9, 0.9),
  outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: [], codeLines: 100, testLines: 0, maxRounds: 2,
};
const jevSkim = { ...jevLight, review: "skim", reviewReason: "size", pLight: 0.5, codeLines: 30 };
const rangeRuns = [
  run("g1", "w40", "handoff", at(5, 10), { handoffShape: { ...jevSkim, range }, usage: usage(1), handoffOutcome: outcome(null, null, 0, 0, null, 0) }),
  run("g2", "w41", "handoff", at(5, 10), { handoffShape: { ...jevLight, range }, usage: usage(2), handoffOutcome: outcome(null, null, 0, 0, null, 0) }),
  run("g3", "w42", "handoff", at(5, 10), { handoffShape: jevLight, usage: usage(4), handoffOutcome: outcome(null, null, 1, 0, null, 1) }),
];
// With the second argument merged-range, only these runs on the merged PR #18 of w43, which a revert on origin/main
// reverts: a handoff with no range, a handoff with a range after it, then an answer run. An extraction comes after the
// merge.
const mergedRangeRuns = [
  run("g4", "w43", "handoff", at(5, 10), {
    handoffShape: { ...jevLight, pLight: 0.5, review: "full", reviewReason: "jev-unsure" },
    usage: usage(1),
    handoffOutcome: outcome(0, 0, 0, 0, null, 0),
  }),
  run("g5", "w43", "handoff", at(5, 12), { ...rangeRuns[0], id: "g5", watchId: "w43", createdAt: at(5, 12), claimedAt: at(5, 12) }),
  run("g6", "w43", "answer", at(5, 13)),
];
// With the second argument range-fallback, only these runs. w44: the merged PR #26 has only a handoff with a range,
// then an answer run: the misses count on that handoff. w45: an earlier PR of the watch has a handoff with no range,
// and the merged PR #27 has only a handoff with a range, then an answer run: the misses count on the handoff of PR #27,
// not on the handoff of the earlier PR. An extraction comes after each merge.
const rangeFallbackRuns = [
  run("g7", "w44", "handoff", at(5, 12), { handoffShape: { ...jevLight, range }, usage: usage(1), handoffOutcome: outcome(null, null, 0, 0, null, 0) }),
  run("g8", "w44", "answer", at(5, 13)),
  run("g9", "w45", "handoff", at(5, 10), { ...mergedRangeRuns[0], id: "g9", watchId: "w45", createdAt: at(5, 10), claimedAt: at(5, 10) }),
  run("g10", "w45", "handoff", at(5, 12), { ...rangeRuns[0], id: "g10", watchId: "w45", createdAt: at(5, 12), claimedAt: at(5, 12) }),
  run("g11", "w45", "answer", at(5, 13)),
];
// With the second argument code-lines (WT-916), only these runs, on the merged PRs #28 to #32 of the git fixture. c1: #28
// has 40 lines in src/a.ts and 120 lines in src/a.test.ts, and the shape counts 40 code lines: ≤skim on a limit of 50.
// c2: #29 has 10 lines in src/b.ts and a binary test file, and the size rule gave skim: ≤skim. c3: #30 has 10 lines in
// src/c.ts and a binary code file, and the size rule did not give skim: ≤200. c4: #31 has 10 lines in src/d.ts and 300
// lines in src/d.test.ts, and a shape with no codeLines: the band counts all 310 lines, ≤500. c5: #32 has 10 lines in
// src/e.ts and no binary file, but the size rule of the shape did not give skim with 10 code lines: the branch at the
// pick had a binary code file, so ≤200, not ≤skim.
const codeLinesRuns = [
  run("c1", "w46", "handoff", at(5, 10), { handoffShape: { ...jevSkim, codeLines: 40, testLines: 120 }, usage: usage(1) }),
  run("c2", "w47", "handoff", at(5, 10), { handoffShape: { ...jevSkim, codeLines: 10, testLines: 0 }, usage: usage(1) }),
  run("c3", "w48", "handoff", at(5, 10), { handoffShape: { ...jevLight, codeLines: 10, testLines: 0 }, usage: usage(1) }),
  run("c4", "w49", "handoff", at(5, 10), { handoffShape: light50, usage: usage(1) }),
  run("c5", "w50", "handoff", at(5, 10), { handoffShape: { ...jevLight, codeLines: 10, testLines: 0 }, usage: usage(1) }),
];
const runs = {
  shapes: shapeRuns, range: rangeRuns, "merged-range": mergedRangeRuns, "range-fallback": rangeFallbackRuns, "code-lines": codeLinesRuns,
}[process.argv[3]]
  ?? baseRuns;
const watches = {
  w1: { id: "w1", prOpenedAt: at(2, 0), prMergedAt: at(5, 0) },
  w2: { id: "w2", prOpenedAt: null, prMergedAt: null },
  w3: { id: "w3", prOpenedAt: null, prMergedAt: null },
  w4: { id: "w4", prOpenedAt: null, prMergedAt: null },
  w5: { id: "w5", prOpenedAt: at(5, 16), prMergedAt: null },
  w6: { id: "w6", prOpenedAt: at(5, 21), prMergedAt: at(6, 0) },
  w7: { id: "w7", prOpenedAt: null, prMergedAt: null },
  w8: { id: "w8", prOpenedAt: null, prMergedAt: null },
  w9: { id: "w9", prOpenedAt: null, prMergedAt: null },
  w10: { id: "w10", prOpenedAt: null, prMergedAt: null },
  w11: { id: "w11", prOpenedAt: null, prMergedAt: null },
  w12: { id: "w12", prOpenedAt: null, prMergedAt: null },
  w13: { id: "w13", prOpenedAt: null, prMergedAt: null },
  w14: { id: "w14", prOpenedAt: null, prMergedAt: null },
  w15: { id: "w15", prOpenedAt: null, prMergedAt: null },
  w16: { id: "w16", prOpenedAt: null, prMergedAt: null },
  w17: { id: "w17", prOpenedAt: null, prMergedAt: null },
  w18: { id: "w18", prOpenedAt: null, prMergedAt: null },
  w19: { id: "w19", prOpenedAt: null, prMergedAt: null },
};
const merged = (id, number) =>
  ({ id, prUrl: `https://github.com/o/watchtower/pull/${number}`, prOpenedAt: at(5, 0), prMergedAt: at(6, 0) });
const open = (id) => ({ id, prUrl: null, prOpenedAt: null, prMergedAt: null });
Object.assign(watches, {
  w20: merged("w20", 10), w21: merged("w21", 11), w22: merged("w22", 12), w23: merged("w23", 13), w24: merged("w24", 14),
  w25: merged("w25", 15), w26: open("w26"), w27: open("w27"),
  w32: merged("w32", 10), w33: merged("w33", 16), w34: merged("w34", 17), w35: merged("w35", 18),
  w36: merged("w36", 21), w37: merged("w37", 22), w38: merged("w38", 23), w39: merged("w39", 25),
  w31: { ...merged("w31", 11), prUrl: "https://github.com/other/watchtower/pull/11" },
  w40: merged("w40", 10), w41: open("w41"), w42: open("w42"), w43: merged("w43", 18), w44: merged("w44", 26),
  // PR #27 opens at 11:00 on the 5th, after g9 of the earlier PR.
  w45: { ...merged("w45", 27), prOpenedAt: at(5, 11) },
  w46: merged("w46", 28), w47: merged("w47", 29), w48: merged("w48", 30), w49: merged("w49", 31), w50: merged("w50", 32),
  ...Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`wx${i}`, open(`wx${i}`)])),
});
// The review rounds, by the run that opened them: the reviewer's seat. h9, h2 and h17 have a blocker. h15 has only a
// non-blocking finding. h2 has a null probability, so its blocker is in no bucket. h17 has no outcome, so its blocker
// is not in full-seat.
const finding = (severity) => ({ severity });
const answered = (severity, ...triages) => ({ severity, answers: triages.map((triage) => ({ triage })) });
const reviews = ["range", "merged-range", "range-fallback", "code-lines"].includes(process.argv[3]) ? [] : process.argv[3] === "shapes" ? [
  // s1: a blocker fixed after an answer was disputed, a non-blocking finding filed, and a non-blocking finding that is
  // not a fault.
  { id: "rv5", reviewerRunId: "s1", findings: [answered("blocking", "answer", "fix"), answered("non-blocking", "file"), answered("non-blocking", "answer")] },
  // s2: a blocker filed, a blocker that is not a fault, and a blocker with no answer.
  { id: "rv6", reviewerRunId: "s2", findings: [answered("blocking", "file"), answered("blocking", "fix", "answer"), answered("blocking")] },
  { id: "rv7", reviewerRunId: "s3", findings: [answered("blocking", "fix")] },
  // s4 has no usage: its blocker is not in $/blocker.
  { id: "rv8", reviewerRunId: "s4", findings: [answered("blocking", "fix")] },
  // Each other handoff run opens a round with no finding, except s8.
  ...shapeRuns
    .filter((r) => r.kind === "handoff" && !["s1", "s2", "s3", "s4", "s8"].includes(r.id))
    .map((r) => ({ id: `rv-${r.id}`, reviewerRunId: r.id, findings: [] })),
] : [
  { id: "rv1", reviewerRunId: "h9", findings: [finding("non-blocking"), finding("blocking")] },
  { id: "rv2", reviewerRunId: "h2", findings: [finding("blocking")] },
  { id: "rv3", reviewerRunId: "h15", findings: [finding("non-blocking")] },
  { id: "rv4", reviewerRunId: "h17", findings: [finding("blocking")] },
];
// The activities of each run in the order that the api stored them, the seq order. The api does not send the seq.
const activity = {
  // 1 h, then a stop and a wait of 4 h, then 30 min: 1.5 h. 1 subagent, 3 tools.
  h1: [
    act("tool", at(3, 10)),
    act("subagent-start", at(3, 10, 10), { id: "s1", type: "general" }),
    act("tool", at(3, 10, 30), { id: "s1", type: "general" }),
    act("subagent-stop", at(3, 10, 40), { id: "s1", type: "general" }),
    act("stop", at(3, 11)),
    act("tool", at(3, 15)),
    act("stop", at(3, 15, 30)),
  ],
  // 2 h, in gaps of 30 min. 2 subagents, 2 tools.
  h2: [
    act("subagent-start", at(4, 10), { id: "s2", type: "general" }),
    act("subagent-start", at(4, 10, 30), { id: "s3", type: "general" }),
    act("tool", at(4, 11)),
    act("tool", at(4, 11, 30)),
    act("subagent-stop", at(4, 12), { id: "s2", type: "general" }),
  ],
  // 21 min. 1 tool.
  h3: [act("tool", at(5, 10)), act("stop", at(5, 10, 21))],
  // 30 min, the stop at 10:30 comes after the tool at 10:30, a wait of 4 h, then 30 min: 1 h.
  h7: [
    act("tool", at(5, 10)),
    act("tool", at(5, 10, 30)),
    act("stop", at(5, 10, 30)),
    act("tool", at(5, 14, 30)),
    act("stop", at(5, 15)),
  ],
  // 20 min, a gap of 10 h with no stop that counts as 30 min, then 20 min: 70 min.
  h9: [
    act("tool", at(5, 10)),
    act("tool", at(5, 10, 20)),
    act("tool", at(5, 20, 20)),
    act("stop", at(5, 20, 40)),
  ],
  h10: [act("tool", at(5, 10)), act("tool", at(5, 10, 10))],
  // A gap of 2 h that starts before 21:00, the end of r2: 30 min. A gap of 10 h that starts at 21:00: 10 h. Then 30 min
  // to the stop: 11 h. With no release of PR #386, or with r4 as the release of PR #386: 1.5 h.
  h12: [act("tool", at(5, 19)), act("tool", at(5, 21)), act("tool", at(6, 7)), act("stop", at(6, 7, 30))],
  // A gap of 1 h, a gap of 2 h that starts at 01:00 on day 11, the end of r4, then 20 min to the stop. Then a wait of
  // 5 h after the stop, which does not count, and a gap of 4 h to the next stop. The note on a long gap names neither
  // gap. After r2: 7 h 20 min. With r4 as the release of PR #386: 30 min, 2 h, 20 min and 4 h, 6 h 50 min. With no
  // release of PR #386: 1 h 50 min.
  h13: [
    act("tool", at(11, 0)), act("tool", at(11, 1)), act("tool", at(11, 3)), act("stop", at(11, 3, 20)),
    act("tool", at(11, 8, 20)), act("stop", at(11, 12, 20)),
  ],
  // 1000 tools, one each minute: 999 min.
  h6: Array.from({ length: 1000 }, (_, i) => act("tool", at(5, 10, i))),
};
const extractions = {
  // Before the merge: no miss. After the merge: a miss.
  w1: [
    { id: "e1", createdAt: at(4, 20) },
    { id: "e2", createdAt: at(6, 10) },
  ],
  // After the merge of the new PR of w6: not a miss of h9, which is on the PR before it.
  w6: [{ id: "e4", createdAt: at(6, 10) }],
  // After the merge of the PR of s2.
  w21: [{ id: "e5", createdAt: at(6, 10) }],
  // After the merge of PR #18 of g4 and g5.
  w43: [{ id: "e6", createdAt: at(6, 10) }],
  // After the merge of PR #26 of g7, and of PR #27 of g10.
  w44: [{ id: "e7", createdAt: at(6, 10) }],
  w45: [{ id: "e8", createdAt: at(6, 10) }],
};
// The failed release checks of w1: e3 is on the check watch, e2 is the same extraction as above.
const checks = { w1: [{ extractionId: "e3" }, { extractionId: "e2" }, { extractionId: null }] };
const byId = { e3: { id: "e3", createdAt: at(7, 10) } };
// Newest first, as the api. PR #386 is in a failed release and in the done release r2 after it, which ends at 21:00
// on day 5. r2 starts before the merge of PR #386 in the script, 2026-11-10T07:15:57Z. r5 starts at that merge, and
// r4 starts after it. With the second argument no-release, the api has no release. With no-prs, each release lists no
// PR, as when the supervisor could not read the PR list: then the script takes r4, not r5.
const pr = (number) => ({ number, title: `PR ${number}`, url: `https://github.com/o/watchtower/pull/${number}`, issue: null });
const release = (id, status, startedAt, finishedAt, prs) =>
  ({ id, status, startedAt, finishedAt, prs: process.argv[3] === "no-prs" ? [] : prs });
const releases = process.argv[3] === "no-release" ? [] : [
  release("r4", "done", at(11, 0, 30), at(11, 1), [pr(391)]),
  release("r5", "done", "2026-11-10T07:15:57.000Z", at(10, 8), [pr(388)]),
  release("r3", "done", at(5, 23), at(6, 0), [pr(390)]),
  release("r2", "done", at(5, 20), at(5, 21), [pr(385), pr(386)]),
  release("r1", "failed", at(5, 14), at(5, 15), [pr(385), pr(386)]),
  release("r0", "done", at(1, 0), at(1, 1), [pr(379)]),
];

const routes = [
  [/^\/runs$/, () => [...runs].reverse()],
  [/^\/releases$/, () => releases],
  [/^\/reviews$/, () => reviews],
  // As the api: the newest 1000 first, by at, then by seq.
  [/^\/runs\/([^/]+)\/activity\?limit=1000$/, ([id]) => (activity[id] ?? [])
    .map((a, seq) => ({ a, seq }))
    .sort((x, y) => Date.parse(y.a.at) - Date.parse(x.a.at) || y.seq - x.seq)
    .slice(0, 1000)
    .map(({ a }) => a)],
  [/^\/watches\/([^/]+)$/, ([id]) => ({ ...watches[id], runs: runs.filter((r) => r.watchId === id) })],
  [/^\/watches\/([^/]+)\/extractions$/, ([id]) => extractions[id] ?? []],
  [/^\/watches\/([^/]+)\/checks$/, ([id]) => checks[id] ?? []],
  [/^\/extractions\/([^/]+)$/, ([id]) => byId[id]],
];
const server = createServer((req, res) => {
  for (const [pattern, handler] of routes) {
    const match = pattern.exec(req.url);
    if (match) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify(handler(match.slice(1))));
    }
  }
  res.statusCode = 404;
  res.end("{}");
});
// The shapes of the fixture go to the file of the first argument: a check parses them with the contract.
writeFileSync(process.argv[2], JSON.stringify(runs.filter((r) => r.handoffShape).map((r) => [r.id, r.handoffShape, r.handoffOutcome ?? null])));
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
EOF
# serve [ARG] starts the fixture api with ARG, and points WATCHTOWER_API_URL at it.
serve() {
  [ -n "$pid" ] && kill "$pid" 2>/dev/null
  rm -f "$tmp/port"
  node "$tmp/api.mjs" "$tmp/shapes.json" "${1:-}" >"$tmp/port" &
  pid=$!
  for _ in $(seq 1 50); do [ -s "$tmp/port" ] && break; sleep 0.1; done
  export WATCHTOWER_API_URL="http://127.0.0.1:$(cat "$tmp/port")"
}
serve
unset WATCHTOWER_TOKEN

# contract_bad prints the ids of the fixture runs whose shape or outcome the contract rejects, or "none". A shape with
# the threshold keys or a maxRounds must be a HandoffShape, as the PATCH of the runner checks it. A shape with none is
# from before WT-921 and must be a StoredHandoffShape. An outcome with rounds, or of a shape with a maxRounds, must be a
# HandoffOutcome, and an outcome from before WT-921 a StoredHandoffOutcome. Each outcome has the nulls of its shape.
# node strips the TypeScript types. The call runs in packages/contract to find zod.
contract_bad() {
  (cd packages/contract && node --experimental-strip-types --no-warnings --input-type=module -e '
    const { HandoffOutcome, HandoffShape, StoredHandoffOutcome, StoredHandoffShape } = await import(`${process.cwd()}/src/schemas.ts`);
    const runs = JSON.parse(await (await import("node:fs/promises")).readFile(process.argv[1], "utf8"));
    const outcomeSchema = (s, o) => (s.maxRounds != null || o.rounds != null ? HandoffOutcome : StoredHandoffOutcome);
    const fits = (s, o) => o === null || (outcomeSchema(s, o).safeParse(o).success
      && (s.review === "full") === (o.sliceBlocking !== null && o.sliceNonBlocking !== null)
      && (s.review !== "full") === (o.sliceBlocking === null && o.sliceNonBlocking === null)
      && (s.proof === "shots" || o.shotOnlyDefects === null));
    const schema = (s) => ("outputThreshold" in s || "lightThreshold" in s || s.maxRounds != null ? HandoffShape : StoredHandoffShape);
    console.log(runs.filter(([, s, o]) => !schema(s).safeParse(s).success || !fits(s, o)).map(([id]) => id).join(" ") || "none");
  ' "$tmp/shapes.json" 2>&1)
}
bad=$(contract_bad)
check "the runs of the base fixture have a StoredHandoffShape and a StoredHandoffOutcome with no maxRounds and no rounds" '[ "$bad" = none ]'

out=$(scripts/handoff-stats --since 2026-11-03 2>&1)
rc=$?
echo "$out"
# row SHAPE prints the columns of the row of the shape, with one space between them.
row() { echo "$out" | awk -v s="$1" '$1 == s { $1 = $1; print }'; }
# shapes prints the first column of the table, the line of the column names first, up to the first empty line.
shapes() { echo "$out" | awk 'NR >= 3 { if (NF == 0) exit; printf "%s ", $1 }'; }

check "the script exits 0" '[ $rc -eq 0 ]'
check "the header names the start of the window" '[[ $out == *"handoff runs since 2026-11-03T00:00:00.000Z"* ]]'
check "output/light: 2 handoffs, 1.5 h, 1 subagent, 3 tools from the one with activity, 1 answer run, 0 merged, no extraction" \
  '[ "$(row output/light)" = "output/light 2 1.50 1.0 3.0 1 0 0" ]'
check "merged counts only the last handoff before the merge, which gets the extraction misses" \
  '[ "$(row output/light | cut -d" " -f7)" = 0 ] && [ "$(row shots/full | cut -d" " -f7)" = 1 ]'
check "an answer run after a handoff that the runner did not claim counts on the claimed handoff before it" \
  '[ "$(row output/light | cut -d" " -f6)" = 1 ]'
check "a run with no activity gets a note" '[[ $out == *"1 run(s) with no activity"*"not in hours/h, subagents/h and tools/h"*h11* ]]'
check "shots/full: 1 handoff, 2 h, 2 subagents, 2 tools, 1 answer run, 1 merged, 2 extractions after the merge" \
  '[ "$(row shots/full)" = "shots/full 1 2.00 2.0 2.0 1 1 2" ]'
check "none: the run with no shape field, the run at the limit, h12 and h13, not the queued run, the running run or the run before the window" \
  '[ "$(row none)" = "none 4 8.83 0.0 252.0 0 0 0" ]'
check "a gap that starts at or after the end of the release of PR #386 counts in full, a gap before it as 30 min at most" \
  '[ "$(row none | cut -d" " -f3)" = 8.83 ]'
check "the note names the end of the first done release that lists PR #386, not of a newer done release" \
  '[[ $out == *"A gap that starts before 2026-11-05T21:00:00.000Z, the end of the release of PR #386, counts as 30 min at most."* ]]'
check "shots/light: a stop at the time of the tool before it ends the turn, so the wait of 4 h does not count" \
  '[ "$(row shots/light)" = "shots/light 1 1.00 0.0 3.0 0 0 0" ]'
check "output/full: a gap of 10 h with no stop before it, before the release of PR #386, counts as 30 min" \
  '[ "$(row output/full)" = "output/full 1 1.17 0.0 3.0 0 0 0" ]'
check "an answer run on a new PR of the watch is not a miss of the handoff on the PR before it" \
  '[ "$(row shots/light | cut -d" " -f6)" = 0 ]'
check "the merge of a new PR of the watch gives no merged and no extraction to the handoff on the PR before it" \
  '[ "$(row output/full | cut -d" " -f7-8)" = "0 0" ]'
check "a handoff whose agent did not start is not in a row, and the answer run after it counts on the handoff before it" \
  '[ "$(row none | cut -d" " -f2)" = 4 ] && [ "$(row output/light | cut -d" " -f6)" = 1 ]'
check "an answer run whose agent did not start is not a miss" '[ "$(row shots/full | cut -d" " -f6)" = 1 ]'
check "a handoff whose agent did not start gets a note" \
  '[[ $out == *"1 handoff run(s) in the window ended before their agent started: not counted."* ]]'
check "a handoff that has not ended gets a note" '[[ $out == *"1 handoff run(s) in the window have not ended: not counted."* ]]'
check "the row with no shape comes first" '[ "$(echo "$out" | sed -n 4p | cut -d" " -f1)" = none ]'
check "the shape rows come after it in name order" \
  '[ "$(shapes)" = "shape none output/full output/light shots/full shots/light " ]'
check "a run at the activity limit gets a note" '[[ $out == *"1 run(s) at the limit of 1000 activities"*h6* ]]'
# longgaps prints the run ids of the note on a long gap after the end of the release of PR #386.
longgaps() { echo "$out" | sed -n 's/^[0-9]* run(s) with a gap of more than 4 h with no stop before it, .*of their row\. //p'; }
check "a gap of more than 4 h after the end of the release of PR #386 with no stop before it gets a note that names the run" \
  '[[ $out == *"1 run(s) with a gap of more than 4 h with no stop before it, after the end of the release of PR #386:"* ]] && [ "$(longgaps)" = h12 ]'
check "the note on a long gap does not name a run with only short gaps, a long gap before the release of PR #386, a gap of exactly 4 h or a wait after a stop" \
  '[[ " $(longgaps) " != *" h9 "* ]] && [[ " $(longgaps) " != *" h13 "* ]] && [[ " $(longgaps) " != *" h7 "* ]]'

serve no-release
out=$(scripts/handoff-stats --since 2026-11-03 2>&1)
check "with no done release of PR #386, each gap counts as 30 min at most" \
  '[ "$(row none | cut -d" " -f3)" = 5.08 ] && [ "$(row output/full | cut -d" " -f3)" = 1.17 ]'
check "with no done release of PR #386, a note says so" \
  '[[ $out == *"No done release lists PR #386 or started after its merge at 2026-11-10T07:15:57.000Z: each gap counts as 30 min at most."* ]]'
check "with no done release of PR #386, no gap gets the note on a long gap" '[[ $out != *"with a gap of more than"* ]]'

serve no-prs
out=$(scripts/handoff-stats --since 2026-11-03 2>&1)
check "with no PR list, the first done release that started after the merge of PR #386, not at it, is its release: a gap from its end counts in full" \
  '[ "$(row none | cut -d" " -f3)" = 6.33 ]'
check "with no PR list, the note names the end of the first done release that started after the merge of PR #386" \
  '[[ $out == *"A gap that starts before 2026-11-11T01:00:00.000Z, the end of the release of PR #386, counts as 30 min at most."* ]]'
serve

serve buckets
bad=$(contract_bad)
check "the runs of the buckets fixture have a HandoffShape with their thresholds and maxRounds or a StoredHandoffShape with none, and a HandoffOutcome with rounds or a StoredHandoffOutcome with none" '[ "$bad" = none ]'
out=$(scripts/handoff-stats --since 2026-11-03 --buckets 2>&1)
rc=$?
echo "$out"
# table TITLE prints the lines of the bucket table under TITLE, with one space between the columns, up to the first
# empty line after it.
table() { echo "$out" | awk -v t="$1" 'index($0, t) == 1 { on = 1; skip = 1; next } on && skip { skip = 0; next } on { if (NF == 0) exit; $1 = $1; print }'; }
check "--buckets exits 0" '[ $rc -eq 0 ]'
check "--buckets keeps the table of the shapes" '[ "$(row shots/full)" = "shots/full 2 2.00 2.0 2.0 1 1 2" ]'
check "the pLight table: a bucket of 0.05 for each pLight, full, light and skim runs, the slice, re-grill and seat blockers, the answer runs and no outcome; a run with no outcome only in no-outcome" \
  '[ "$(table "pLight buckets")" = "pLight full full-slice full-regrill full-seat light light-regrill light-answers skim skim-regrill skim-answers no-outcome
0.20-0.25+range 0 0 0 0 0 0 0 1 1 0 0
0.30-0.35 0 0 0 0 0 0 0 0 0 0 2
0.55-0.60 0 0 0 0 0 0 0 2 1 1 0
0.60-0.65 1 0 1 0 0 0 0 0 0 0 0
0.90-0.95 1 1 0 1 2 1 1 0 0 0 3
0.95-1.00 0 0 0 0 1 0 0 0 0 0 0" ]'
check "the pOutput table: shots runs with a shot, shot-only defects, output runs, output runs with a defect and no outcome; a run with no outcome only in no-outcome" \
  '[ "$(table "pOutput buckets")" = "pOutput shots shots-only output output-defects no-outcome
0.30-0.35 0 0 0 0 2
0.50-0.55 1 1 0 0 0
0.85-0.90 1 0 0 0 0
0.90-0.95 0 0 4 1 3
0.90-0.95+range 0 0 1 0 0
0.95-1.00 0 0 1 0 0" ]'
check "a run with a null probability or no shape is in no bucket, and a note gives the count" \
  '[[ $out == *"6 handoff run(s) with no shape or with a null probability: in no bucket."* ]]'
check "the review reasons table: the count of the runs for each review reason, in name order, with review-path, the merge+range of a skim after a merge run and the hold-path of a stored shape" \
  '[ "$(table "Review reasons")" = "reviewReason handoffs
hold-path 2
jev 5
jev-unsure 1
merge+range 2
review-path 2
size 2
user 1" ]'
check "the review paths table: the count of the runs that each matched path gave the full review, the most first" \
  '[ "$(table "Review paths")" = "reviewPath handoffs
packages/runner/src/tools.ts 2
packages/runner/src/gate.ts 1" ]'
out=$(scripts/handoff-stats --since 2026-11-03 2>&1)
check "with no --buckets, no bucket table" '[[ $out != *"buckets"* ]]'
check "with no --buckets, no review reasons and no review paths" '[[ $out != *"Review reasons"* ]] && [[ $out != *"Review paths"* ]]'
serve

# The git fixture of --shapes: origin is o/watchtower, and origin/main holds the merges of the PRs of the shapes
# fixture and the two reverts.
root=$(pwd)
repo="$tmp/repo"
git init -q -b main "$repo"
(
  cd "$repo"
  export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
  git commit -q --allow-empty -m init
  # pr NUMBER LINES [BRANCH] merges a branch that adds a file of LINES lines, as GitHub merges a PR.
  pr() {
    git checkout -q -b "${3:-b$1}"
    seq 1 "$2" >"f$1"
    git add "f$1" && git commit -q -m "change $1"
    git checkout -q main
    git merge -q --no-ff "${3:-b$1}" -m "Merge pull request #$1 from o/${3:-b$1}"
  }
  pr 10 30
  # A commit on main after the merge of #10, of 400 lines, whose subject ends "(#10)", and a revert of it. The merge
  # commit of #10 wins over it: the band of #10 comes from the merge commit, and the revert is not a revert of #10.
  seq 1 400 >fix10 && git add fix10 && git commit -q -m "fix (#10)"
  git revert --no-edit HEAD >/dev/null
  pr 11 150
  pr 12 300
  pr 13 600
  # A squash: one commit on main whose subject ends with the PR number.
  seq 1 10 >f14 && git add f14 && git commit -q -m "a squash (#14)"
  # A revert of the squash of #14, and then a newer squash "redo (#14)" of 10 lines: the band of #14 comes from the
  # redo, and the revert of the first squash is still a revert of #14.
  git revert --no-edit HEAD >/dev/null
  seq 1 10 >f14 && git add f14 && git commit -q -m "redo (#14)"
  git commit -q --allow-empty -m 'Revert "change 11"' -m "Reverts O/WatchTower#11"
  pr 20 1 revert-12-b12
  git checkout -q -b b16 && git mv f11 g11 && git commit -q -m "change 16" && git checkout -q main
  git merge -q --no-ff b16 -m "Merge pull request #16 from o/b16"
  git checkout -q -b b17 && printf '\0\1\2' >bin17 && git add bin17 && git commit -q -m "change 17" && git checkout -q main
  git merge -q --no-ff b17 -m "Merge pull request #17 from o/b17"
  pr 21 50
  pr 22 200
  pr 23 500
  pr 18 100
  # The branch of PR #19 reverts the merge of #18 with git revert -m 1, and the commit "change 10", which is no merge
  # commit: #10 gets no revert.
  git checkout -q -b wt-9-revert
  git revert --no-edit -m 1 HEAD >/dev/null
  git revert --no-edit "$(git log -1 --format=%H --grep='^change 10$')" >/dev/null
  git checkout -q main
  git merge -q --no-ff wt-9-revert -m "Merge pull request #19 from o/wt-9-revert"
  # The branch of PR #24 has a commit of 400 lines whose subject ends "(#10)", and a revert of it. It is no squash of
  # #10: the band and the revert of #10 come from its merge commit.
  git checkout -q -b b24 && seq 1 400 >f24 && git add f24 && git commit -q -m "follow-up (#10)"
  git revert --no-edit HEAD >/dev/null && git checkout -q main
  git merge -q --no-ff b24 -m "Merge pull request #24 from o/b24"
  # code NUMBER FILE LINES [FILE LINES]… merges a branch that adds each FILE: of LINES lines, or binary with -.
  code() {
    local number=$1
    shift
    git checkout -q -b "b$number" && mkdir -p src
    while [ $# -gt 0 ]; do
      if [ "$2" = - ]; then printf '\0\1\2' >"$1"; else seq 1 "$2" >"$1"; fi
      git add "$1" && shift 2
    done
    git commit -q -m "change $number" && git checkout -q main
    git merge -q --no-ff "b$number" -m "Merge pull request #$number from o/b$number"
  }
  code 28 src/a.ts 40 src/a.test.ts 120
  code 29 src/b.ts 10 src/b.test.png -
  code 30 src/c.ts 10 src/c.png -
  code 31 src/d.ts 10 src/d.test.ts 300
  code 32 src/e.ts 10
  git remote add origin https://github.com/o/watchtower.git
  git update-ref refs/remotes/origin/main HEAD
)
# The commit of origin/main before the merge of #13: a check sets origin/main back to it, as a checkout with no fetch.
before13=$(git -C "$repo" rev-parse 'HEAD^{/^Merge pull request #13 }^1')
serve shapes
bad=$(contract_bad)
check "the runs of the shapes fixture have a StoredHandoffShape and a StoredHandoffOutcome with no maxRounds and no rounds" '[ "$bad" = none ]'
out=$(cd "$repo" && "$root/scripts/handoff-stats" --since 2026-11-03 --shapes 2>&1)
rc=$?
echo "$out"
check "--shapes exits 0" '[ $rc -eq 0 ]'
check "--shapes keeps the table of the shapes" '[ "$(row output/light | head -1 | cut -d" " -f2)" = 12 ]'
check "the shapes table: cost/run of the runs with usage, the seat faults by the triage of the last answer, the slice and re-grill blockers of the runs with a count, not-fault, \$/blocker, the misses and the reverts" \
  '[ "$(table "Shapes:")" = "shape runs cost/run seat-B/run seat-N/run slice-B/run regrill-B/run not-fault \$/blocker answers extractions reverts
none* 3 1.00 0.00 0.00 - - 0 - 0 0 0
output/full* 3 1.00 0.00 0.00 - - 0 - 0 0 1
output/light 12 1.45 0.09 0.00 - 0.00 1 16.00 1 1 1
output/skim* 5 1.20 0.20 0.20 - 1.00 1 3.00 0 0 0
shots/full* 4 5.67 0.50 0.00 1.00 0.50 0 4.25 0 0 2" ]'
check "\$/blocker divides the cost by the blockers of the runs with usage only, not by the blocker of a run with no usage" \
  '[ "$(table "Shapes:" | grep "^shots/full" | cut -d" " -f4,9)" = "0.50 4.25" ]'
check "the size bands table: ≤skim by the limit of the shape, a shape with no limit in ≤200, ≤500, >500, and unknown for an open PR and a merge not in the log" \
  '[ "$(table "Size bands:")" = "size/review runs cost/run seat-B/run seat-N/run slice-B/run regrill-B/run not-fault \$/blocker answers extractions reverts
≤skim/full* 1 2.00 0.00 0.00 - - 0 - 0 0 0
≤skim/light* 1 1.00 - - - - 0 - 0 0 0
≤skim/skim* 2 1.50 0.50 0.50 - 1.00 1 1.50 0 0 0
≤200/full* 3 2.33 0.00 0.00 0.00 0.00 0 - 0 0 2
≤200/light* 1 4.00 1.00 0.00 - 0.00 1 4.00 0 1 1
≤200/skim* 1 1.00 0.00 0.00 - - 0 - 0 0 0
≤500/full* 2 5.50 0.50 0.00 2.00 1.00 0 2.75 0 0 1
≤500/skim* 1 1.00 0.00 0.00 - - 0 - 0 0 0
>500/full* 1 - 1.00 0.00 - - 0 - 0 0 0
unknown/light 10 1.22 0.00 0.00 - - 0 - 1 0 0
unknown/skim* 1 1.00 0.00 0.00 - - 0 - 0 0 0" ]'
check "a PR of an other repo with the number of a PR of origin is unknown, with no revert, and not in the band of that PR" \
  '[ "$(table "Size bands:" | grep "^unknown/skim")" = "unknown/skim* 1 1.00 0.00 0.00 - - 0 - 0 0 0" ] && [ "$(table "Size bands:" | grep "^≤200/skim" | cut -d" " -f2,12)" = "1 0" ]'
# nomerge prints the line of the note on the handoffs on a merged PR with no merge commit in origin/main.
nomerge() { echo "$out" | grep "handoff run(s) on a merged PR that is not of the repo of origin"; }
check "each handoff on a merged PR of an other repo or with no merge commit in origin/main gets a note, an earlier handoff on the PR too: band unknown, revert not known, fetch" \
  '[[ $(nomerge) == "4 handoff run(s) on a merged PR that is not of the repo of origin (o/watchtower), or with no merge commit in origin/main: the size band of a run with a shape and no range is unknown, and reverts counts the merged handoff of the PR as 0, but its revert is not known. The last commit of origin/main is of 20"*": run git fetch origin main to read newer merges. s12, s17, s19, s6" ]]'
check "an earlier handoff with no shape on a merged PR with no merge commit in origin/main is in no size band and no reverts, and so not in the note" \
  '[[ $(nomerge) == "4 "* ]] && [[ $(nomerge) != *s18* ]]'
check "a merged handoff with no shape on a PR with no merge commit in origin/main is in the note: its row counts its reverts as 0" \
  '[[ $(nomerge) == *"s12, s17, s19, s6" ]] && [ "$(table "Shapes:" | grep "^none" | cut -d" " -f1,2,12)" = "none* 3 0" ]'
lower=$(table "Shapes:"; table "Size bands:")
git -C "$repo" remote set-url origin https://github.com/O/Watchtower.git
out=$(cd "$repo" && "$root/scripts/handoff-stats" --since 2026-11-03 --shapes 2>&1)
check "an origin URL in an other letter case gives the same bands and reverts" '[ "$(table "Shapes:"; table "Size bands:")" = "$lower" ]'
git -C "$repo" remote set-url origin https://github.com/o/watchtower.git
git -C "$repo" update-ref refs/remotes/origin/main "$before13"
out=$(cd "$repo" && "$root/scripts/handoff-stats" --since 2026-11-03 --shapes 2>&1)
check "an origin/main from before some merges gives a note with the count of the handoffs on a merged PR with no merge commit in it" \
  '[[ $(nomerge) == "12 handoff run(s) "*"run git fetch origin main to read newer merges. s10, s11, s12, s13, s14, s15, s17, s19, s4, s5, s6, s9" ]]'
git -C "$repo" update-ref refs/remotes/origin/main "$(git -C "$repo" rev-parse main)"
out=$(cd "$repo" && "$root/scripts/handoff-stats" --since 2026-11-03 --shapes 2>&1)
# ≤200/full has two reverts: #18 by git revert -m 1, and #14 by a revert of its first squash.
check "a git revert -m 1 of the merge of a PR, merged from a branch, is a revert of the PR; a revert of a commit that is no merge commit is not" \
  '[ "$(table "Size bands:" | grep "^≤200/full" | cut -d" " -f12)" = 2 ] && [ "$(table "Size bands:" | grep "^≤skim/" | cut -d" " -f12 | tr "\n" " ")" = "0 0 0 " ] && [ "$(git -C "$repo" log --format=%s origin/main | grep -c "^Revert \"change 10\"")" = 1 ]'
# bandrun BAND/REVIEW prints the runs of the row of the size bands table.
bandrun() { table "Size bands:" | awk -v k="$1" '$1 == k || $1 == k "*" { print $2 }'; }
check "a revert of a squash of a PR with no merge commit is a revert of the PR, when a newer squash of the PR comes after it" \
  '[ "$(table "Size bands:" | grep "^≤200/full" | cut -d" " -f12)" = 2 ] && [ "$(git -C "$repo" log --format=%s origin/main | grep -E "^(redo \(#14\)|Revert \"a squash \(#14\)\")$" | tr "\n" "|")" = "redo (#14)|Revert \"a squash (#14)\"|" ]'
check "a PR on the edge of a band is in the band: 50 lines on a limit of 50 in ≤skim, 200 lines in ≤200, 500 lines in ≤500" \
  '[ "$(bandrun ≤skim/skim) $(bandrun ≤200/full) $(bandrun ≤500/full) $(bandrun ">500/full")" = "2 3 2 1" ]'
check "a PR that renames a file of 150 lines is ≤500, as the size rule counts a rename: a delete and an add" \
  '[ "$(bandrun ≤500/skim)" = 1 ] && [ -z "$(bandrun ">500/skim")" ]'
# A git that finds renames: --no-renames in the args becomes -M. The numstat of #16 then has a record with no counts.
# type -P gives the file of git, also when git is a shell function. The quotes keep a path with a space.
mkdir "$tmp/renames"
printf '#!/bin/sh\nfor a; do shift; [ "$a" = --no-renames ] && a=-M; set -- "$@" "$a"; done\nexec '"'"'%s'"'"' "$@"\n' "$(type -P git)" >"$tmp/renames/git"
chmod +x "$tmp/renames/git"
saved=$out
out=$(cd "$repo" && PATH="$tmp/renames:$PATH" "$root/scripts/handoff-stats" --since 2026-11-03 --shapes 2>&1)
check "a count that is not a number gives the band unknown, not >500" \
  '[ "$(bandrun unknown/skim)" = 2 ] && [ -z "$(bandrun ">500/skim")$(bandrun ≤500/skim)" ]'
out=$saved
check "a PR with only a binary file is not ≤skim, as the size rule, but ≤200 by its text lines" \
  '[ "$(table "Size bands:" | grep "^≤200/skim" | cut -d" " -f2)" = 1 ] && [ "$(table "Size bands:" | grep "^≤skim/skim" | cut -d" " -f2)" = 2 ]'
check "an earlier handoff on the merged PR of its watch gets the band of the PR, not unknown" \
  '[ "$(table "Size bands:" | grep "^≤skim/full")" = "≤skim/full* 1 2.00 0.00 0.00 - - 0 - 0 0 0" ] && [ -z "$(table "Size bands:" | grep "^unknown/full")" ]'
check "a commit of a merged branch whose subject ends with the number of a PR is no squash of it: the runs on #10 stay ≤skim, with no revert" \
  '[ "$(table "Size bands:" | grep "^≤skim/" | cut -d" " -f1,2,12 | tr "\n" " ")" = "≤skim/full* 1 0 ≤skim/light* 1 0 ≤skim/skim* 2 0 " ]'
check "a squash of a PR that loses to its merge commit is not the PR: a revert of it does not revert the PR, and the runs on #10 stay ≤skim" \
  '[ "$(table "Size bands:" | grep "^≤skim/" | cut -d" " -f1,2,12 | tr "\n" " ")" = "≤skim/full* 1 0 ≤skim/light* 1 0 ≤skim/skim* 2 0 " ] && [ "$(git -C "$repo" log --format=%s origin/main | grep -c "^Revert \"fix (#10)\"")" = 1 ]'
check "seat-B/run and seat-N/run divide by the runs that opened a review round: a failed run with no round does not lower them" \
  '[ "$(table "Shapes:" | grep "^output/light" | cut -d" " -f4,5)" = "0.09 0.00" ] && [ "$(table "Size bands:" | grep "^≤skim/light" | cut -d" " -f4,5)" = "- -" ]'
check "the runs that opened no review round get a note" \
  '[[ $out == *"1 handoff run(s) that opened no review round: not in seat-B/run and seat-N/run."* ]]'
check "a row under 10 runs gets a note" '[[ $out == *"* fewer than 10 runs: too few runs for a change of a threshold."* ]]'
check "the runs with no usage get a note" '[[ $out == *"3 handoff run(s) with no usage: not in cost/run and \$/blocker."* ]]'
check "a finding with no answer gets a note" '[[ $out == *"1 finding(s) with no answer: not in seat-B/run, seat-N/run and not-fault."* ]]'
check "a run with no shape gets a note" '[[ $out == *"3 handoff run(s) with no shape: not in the size bands."* ]]'
out=$(cd "$tmp" && "$root/scripts/handoff-stats" --since 2026-11-03 --shapes 2>&1)
check "outside a checkout, each size band is unknown and a note says so" \
  '[ "$(table "Size bands:" | cut -d" " -f1 | tail -n +2 | tr "\n" " ")" = "unknown/full* unknown/light unknown/skim* " ] && [[ $out == *"git log origin/main failed"* ]]'
out=$(cd "$repo" && "$root/scripts/handoff-stats" --since 2026-11-03 2>&1)
check "with no --shapes, no shapes and no size bands tables" '[[ $out != *"Shapes:"* ]] && [[ $out != *"Size bands:"* ]]'
serve

# The runs with a range (WT-895) count in rows of their own, so that the rows of the shapes stay on whole branches.
serve range
bad=$(contract_bad)
check "the runs of the range fixture have a HandoffShape with a range and maxRounds, and a HandoffOutcome with rounds" '[ "$bad" = none ]'
out=$(cd "$repo" && "$root/scripts/handoff-stats" --since 2026-11-03 --buckets --shapes 2>&1)
rc=$?
echo "$out"
check "--buckets --shapes on the range fixture exits 0" '[ $rc -eq 0 ]'
check "a run with a range has the row of its shape with +range" '[ "$(shapes)" = "shape none output/light output/light+range output/skim+range " ]'
check "the pLight table puts a run with a range in a bucket of its own" \
  '[ "$(table "pLight buckets")" = "pLight full full-slice full-regrill full-seat light light-regrill light-answers skim skim-regrill skim-answers no-outcome
0.50-0.55+range 0 0 0 0 0 0 0 1 0 0 0
0.90-0.95 0 0 0 0 1 1 0 0 0 0 0
0.90-0.95+range 0 0 0 0 1 0 0 0 0 0 0" ]'
check "the pOutput table puts a run with a range in a bucket of its own" \
  '[ "$(table "pOutput buckets")" = "pOutput shots shots-only output output-defects no-outcome
0.90-0.95 0 0 1 0 0
0.90-0.95+range 0 0 2 0 0" ]'
check "the review reasons table counts a run with a range in a row of its own" \
  '[ "$(table "Review reasons")" = "reviewReason handoffs
jev 1
jev+range 1
size+range 1" ]'
check "the shapes table has the rows of the runs with a range" \
  '[ "$(table "Shapes:" | cut -d" " -f1,2,3)" = "shape runs cost/run
output/light* 1 4.00
output/light+range* 1 2.00
output/skim+range* 1 1.00" ]'
check "the size bands table puts a run with a range in the band range, also on a merged PR" \
  '[ "$(table "Size bands:" | cut -d" " -f1,2)" = "size/review runs
range/light* 1
range/skim* 1
unknown/light* 1" ]'
serve

# On a merged PR, the misses of the merge count on the last handoff with no range, which reviewed the whole branch
# (WT-895). An answer run counts on the handoff before it.
serve merged-range
bad=$(contract_bad)
check "the runs of the merged-range fixture have a HandoffShape with maxRounds and a HandoffOutcome with rounds" '[ "$bad" = none ]'
out=$(cd "$repo" && "$root/scripts/handoff-stats" --since 2026-11-03 --shapes 2>&1)
rc=$?
echo "$out"
check "--shapes on the merged-range fixture exits 0" '[ $rc -eq 0 ]'
check "merged, the extraction and the revert of a merged PR count on the last handoff with no range, and the answer run on the handoff with a range before it" \
  '[ "$(row output/full | cut -d" " -f2,6,7,8)" = "1 0 1 1" ] && [ "$(row output/skim+range | cut -d" " -f2,6,7,8)" = "1 1 0 0" ] && [ "$(table "Shapes:" | cut -d" " -f1,2,10,11,12)" = "shape runs answers extractions reverts
output/full* 1 0 1 1
output/skim+range* 1 1 0 0" ]'
serve

# With no handoff on the last PR with no range, the misses count on the last handoff before the merge (WT-895).
serve range-fallback
bad=$(contract_bad)
check "the runs of the range-fallback fixture have a HandoffShape with maxRounds and a HandoffOutcome with rounds" '[ "$bad" = none ]'
out=$(cd "$repo" && "$root/scripts/handoff-stats" --since 2026-11-03 --shapes 2>&1)
rc=$?
echo "$out"
check "--shapes on the range-fallback fixture exits 0" '[ $rc -eq 0 ]'
check "with only handoffs with a range before the merge, merged, the answer run and the extraction count on the last of them" \
  '[ "$(row output/light+range | cut -d" " -f2,6,7,8)" = "1 1 1 1" ]'
check "a handoff with no range on an earlier PR of the watch gets no answer run and no miss of the merged PR" \
  '[ "$(row output/full | cut -d" " -f2,6,7,8)" = "1 0 0 0" ] && [ "$(row output/skim+range | cut -d" " -f2,6,7,8)" = "1 1 1 1" ]'
check "the note on a PR with no merge commit lists a merged handoff with a range for its revert, and its band is range, not unknown" \
  '[[ $(nomerge) == "2 handoff run(s) on a merged PR that is not of the repo of origin (o/watchtower), or with no merge commit in origin/main: the size band of a run with a shape and no range is unknown, and reverts counts the merged handoff of the PR as 0, but its revert is not known. "*" g10, g7" ]] && [ "$(table "Size bands:" | grep range/ | cut -d" " -f1,2)" = "range/light* 1
range/skim* 1" ]'
serve

# The size band counts the code lines of the shape, as the size rule of the runner: a test file does not count (WT-916).
serve code-lines
bad=$(contract_bad)
check "the runs of the code-lines fixture have a HandoffShape with maxRounds or a StoredHandoffShape with none" '[ "$bad" = none ]'
out=$(cd "$repo" && "$root/scripts/handoff-stats" --since 2026-11-03 --shapes 2>&1)
rc=$?
echo "$out"
check "--shapes on the code-lines fixture exits 0" '[ $rc -eq 0 ]'
check "a skim run of 40 code lines and 120 test lines on a limit of 50 is ≤skim, not ≤200" \
  '[ "$(table "Size bands:" | grep "^≤skim/skim" | cut -d" " -f1,2)" = "≤skim/skim* 2" ] && [ -z "$(table "Size bands:" | grep "^≤200/skim")" ]'
check "a binary test file does not keep a run out of ≤skim, a binary code file does, and a shape with no codeLines counts all the lines of the PR" \
  '[ "$(table "Size bands:" | cut -d" " -f1,2)" = "size/review runs
≤skim/skim* 2
≤200/light* 2
≤500/light* 1" ]'
check "an output shape whose size rule did not give skim with its codeLines in the limit is not ≤skim, also with no binary file in the merge" \
  '[ -z "$(table "Size bands:" | grep "^≤skim/light")" ]'
serve

out=$(scripts/handoff-stats --since 2026-12-01 2>&1)
check "an empty window still prints the row with no shape" '[ "$(row none)" = "none 0 - - - 0 0 0" ]'
check "an empty window gives no shape rows" '[ "$(shapes)" = "shape none " ]'

out=$(scripts/handoff-stats --since nope 2>&1)
rc=$?
check "a date that does not parse is a usage error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"--since needs a date"* ]]'

out=$(scripts/handoff-stats --since 2026-02-30 2>&1)
rc=$?
check "a day that the month does not have is a usage error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"--since needs a date"* ]]'

out=$(scripts/handoff-stats --since 2026-11-03T24:00Z 2>&1)
rc=$?
check "an hour of 24 is a usage error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"--since needs a date"* ]]'

out=$(scripts/handoff-stats --since 2026-11-03T10:60Z 2>&1)
rc=$?
check "a minute of 60 is a usage error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"--since needs a date"* ]]'

out=$(TZ=Asia/Makassar scripts/handoff-stats --since 2026-11-03T00:00 2>&1)
rc=$?
check "a time with no offset is a usage error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"--since needs a date"* ]]'

out=$(TZ=Asia/Makassar scripts/handoff-stats --since 2026-11-03T08:00+08:00 2>&1)
check "a time with an offset gives the time in UTC" '[[ $out == *"handoff runs since 2026-11-03T00:00:00.000Z"* ]]'

out=$(TZ=Asia/Makassar scripts/handoff-stats --since 2026-11-03 2>&1)
check "a date is the start of the day in UTC" '[[ $out == *"handoff runs since 2026-11-03T00:00:00.000Z"* ]]'

out=$(WATCHTOWER_API_URL=http://127.0.0.1:1 scripts/handoff-stats 2>&1)
rc=$?
check "an api that does not answer is exit 1" '[ $rc -eq 1 ] && [[ $out == *"does not answer"* ]]'

[ "$fails" -eq 0 ] || { echo "$fails failed"; exit 1; }
