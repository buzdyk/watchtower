import { describe, expect, it } from "vitest";
import { Watch } from "./watches.ts";
import {
  HandoffOutcome,
  HandoffShape,
  REVIEW_RANGE_COMMITS_MAX,
  REVIEW_RANGE_FILES_MAX,
  StoredHandoffShape,
} from "./handoff.ts";
import { Run, SetFullHandoff } from "./runs.ts";
import { UpdateRun } from "./chats.ts";

describe("handoff shapes", () => {
  const shape = {
    proof: "output",
    proofReason: "jev",
    review: "full",
    reviewReason: "review-path",
    model: "jev-latest@1.14.0",
    pOutput: 0.9,
    pLight: 0.95,
    outputThreshold: 0.8,
    lightThreshold: 0.8,
    skimMaxLines: 50,
    reviewPaths: ["packages/runner/src/gate.ts"],
    maxRounds: 2,
    codeLines: 40,
    testLines: 120,
  };

  const noJev = {
    proof: "shots",
    proofReason: "no-jev",
    review: "full",
    reviewReason: "no-jev",
    model: null,
    pOutput: null,
    pLight: null,
    outputThreshold: null,
    lightThreshold: null,
    skimMaxLines: null,
    reviewPaths: null,
    codeLines: null,
    testLines: null,
    maxRounds: 2,
  };
  // jev takes a threshold equal to its probability, jev-unsure a threshold above it.
  const jev = { model: "jev-latest@1.14.0", pOutput: 0.5, pLight: 0.5, skimMaxLines: 50, codeLines: 10, testLines: 0, maxRounds: 2 };
  const at = { output: { jev: 0.5, "jev-unsure": 0.6 }, light: { jev: 0.5, "jev-unsure": 0.6, "review-path": 0.1 } } as const;
  // The review paths that go with each review reason: only review-path has a match.
  const pathsOf = (reviewReason: string) => (reviewReason === "review-path" ? ["packages/runner/src/gate.ts"] : []);

  it("takes each shape that the rules of the pick can give", () => {
    expect(HandoffShape.safeParse(shape).success).toBe(true);
    expect(HandoffShape.safeParse(noJev).success).toBe(true);
    expect(HandoffShape.safeParse({ ...noJev, proofReason: "user", reviewReason: "user" }).success).toBe(true);
    for (const [proof, proofReason] of [["output", "jev"], ["shots", "jev-unsure"]]) {
      for (const [review, reviewReason] of [["light", "jev"], ["full", "jev-unsure"], ["full", "review-path"]]) {
        const thresholds = {
          outputThreshold: at.output[proofReason as keyof typeof at.output],
          lightThreshold: at.light[reviewReason as keyof typeof at.light],
        };
        const reviewPaths = pathsOf(reviewReason!);
        expect(HandoffShape.safeParse({ ...jev, ...thresholds, proof, proofReason, review, reviewReason, reviewPaths }).success).toBe(true);
      }
    }
  });

  it("refuses a shape that the rules of the pick cannot give", () => {
    for (const bad of [
      // user and no-jev give the safe value, with no Jev answer, on both axes.
      { ...noJev, proof: "output" },
      { ...noJev, review: "light" },
      { ...noJev, proof: "output", proofReason: "user", reviewReason: "user" },
      { ...noJev, model: "jev-latest@1.14.0" },
      { ...noJev, pOutput: 0.9 },
      { ...noJev, pLight: 0.9 },
      { ...noJev, proofReason: "user" },
      { ...shape, proofReason: "user" },
      { ...shape, proof: "shots", proofReason: "user" },
      { ...noJev, reviewReason: "jev-unsure", ...jev },
      // A shape with no Jev answer has no thresholds and no size limit.
      { ...noJev, outputThreshold: 0.8 },
      { ...noJev, lightThreshold: 0.8 },
      { ...noJev, skimMaxLines: 50 },
      { ...noJev, skimMaxLines: 0 },
      // A Jev answer has the model and both probabilities.
      { ...shape, model: null },
      { ...shape, pOutput: null },
      { ...shape, pLight: null },
      { ...shape, model: "" },
      // A Jev answer has both thresholds, from 0 to 1.
      { ...shape, outputThreshold: null },
      { ...shape, lightThreshold: null },
      { ...shape, outputThreshold: 1.1 },
      { ...shape, lightThreshold: -0.1 },
      // A Jev answer has the size limit, a whole number of 0 or more.
      { ...shape, skimMaxLines: null },
      { ...shape, skimMaxLines: -1 },
      { ...shape, skimMaxLines: 12.5 },
      // jev needs a probability at or above the threshold of its axis, jev-unsure below it.
      { ...shape, outputThreshold: 0.91 },
      { ...shape, proof: "shots", proofReason: "jev-unsure" },
      { ...shape, review: "light", reviewReason: "jev", lightThreshold: 0.96 },
      { ...shape, reviewReason: "jev-unsure", lightThreshold: 0.95 },
      // jev gives the cheap value, jev-unsure the safe value.
      { ...shape, proof: "shots" },
      { ...shape, proof: "output", proofReason: "jev-unsure" },
      { ...shape, review: "full", reviewReason: "jev" },
      { ...shape, review: "light", reviewReason: "jev-unsure" },
      // review-path is only on the review, and gives full.
      { ...shape, proof: "shots", proofReason: "review-path" },
      { ...shape, review: "light" },
      // A Jev answer has the review paths: review-path with a match, another reason with none. Sorted, at most 20.
      { ...shape, reviewPaths: null },
      { ...shape, reviewPaths: [] },
      { ...shape, reviewReason: "jev-unsure", lightThreshold: 0.96 },
      { ...shape, reviewPaths: ["b.ts", "a.ts"] },
      { ...shape, reviewPaths: ["a.ts", "a.ts"] },
      { ...shape, reviewPaths: [""] },
      { ...shape, reviewPaths: Array.from({ length: 21 }, (_, i) => `f${String(i).padStart(2, "0")}.ts`) },
      // A shape with no Jev answer has no review paths.
      { ...noJev, reviewPaths: [] },
      { ...noJev, proofReason: "user", reviewReason: "user", reviewPaths: [] },
      // hold-path is the rule 4 of before WT-845: only a stored shape has it.
      { ...shape, reviewReason: "hold-path" },
      { ...shape, reviewReason: "hold-path", reviewPaths: [] },
      { ...shape, proof: "shots", proofReason: "hold-path" },
      // The runner records the round cap, a whole number of 0 or more, with a Jev answer or with none.
      { ...shape, maxRounds: null },
      { ...noJev, maxRounds: null },
      { ...shape, maxRounds: -1 },
      { ...shape, maxRounds: 1.5 },
    ]) {
      expect(HandoffShape.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  // The size rule (ADR 0031): skim only with the reason size, output proof and a Jev answer.
  describe("the skim review", () => {
    const skim = { ...shape, review: "skim", reviewReason: "size", reviewPaths: [] };

    it("takes skim with the reason size, output proof and a Jev answer, at each pLight", () => {
      expect(HandoffShape.safeParse(skim).success).toBe(true);
      expect(HandoffShape.safeParse({ ...skim, pLight: 0.1 }).success).toBe(true);
    });

    it("refuses skim with any other reason", () => {
      for (const reviewReason of ["jev", "jev-unsure", "review-path", "hold-path", "user", "no-jev", "merge"]) {
        expect(HandoffShape.safeParse({ ...skim, reviewReason }).success, reviewReason).toBe(false);
      }
      expect(HandoffShape.safeParse({ ...noJev, review: "skim", reviewReason: "size" }).success).toBe(false);
    });

    // A claim compares the head of the pick with HEAD (WT-1023).
    it("takes the head of the pick on a skim of the size rule with no range, and refuses it on another shape", () => {
      const head = "a".repeat(40);
      expect(HandoffShape.parse({ ...skim, head })).toEqual({ ...skim, head });
      expect(StoredHandoffShape.parse({ ...skim, head })).toEqual({ ...skim, head });
      expect(HandoffShape.safeParse({ ...skim, head: "abc" }).success).toBe(false);
      expect(HandoffShape.safeParse({ ...shape, head }).success).toBe(false);
      const range = { from: "b".repeat(40), to: head, commits: [head], files: null };
      expect(HandoffShape.safeParse({ ...skim, range, head }).success).toBe(false);
    });

    it("refuses skim with shots proof", () => {
      expect(HandoffShape.safeParse({ ...skim, proof: "shots", proofReason: "jev-unsure" }).success).toBe(false);
    });

    it("refuses the reason size on the proof axis, or with a review that is not skim", () => {
      expect(HandoffShape.safeParse({ ...skim, proofReason: "size" }).success).toBe(false);
      expect(HandoffShape.safeParse({ ...skim, proof: "shots", proofReason: "size" }).success).toBe(false);
      for (const review of ["light", "full"]) {
        expect(HandoffShape.safeParse({ ...skim, review }).success, review).toBe(false);
      }
    });
  });

  // The merge rule (WT-1012): a handoff run with a range gets skim with the reason merge, with either proof, with a Jev
  // answer or with none.
  describe("the merge rule", () => {
    const range = { from: "a".repeat(40), to: "b".repeat(40), commits: ["b".repeat(40)], files: ["a.ts", "packages/runner/src/gate.ts"] };
    const merge = { ...shape, review: "skim", reviewReason: "merge", reviewPaths: [], range };
    const unsure = { ...merge, proof: "shots", proofReason: "jev-unsure", outputThreshold: 0.95 };
    const noAnswer = { ...noJev, review: "skim", reviewReason: "merge", reviewPaths: [], codeLines: 10, testLines: 0, range };
    const pathNoAnswer = { ...noAnswer, review: "full", reviewReason: "review-path", reviewPaths: ["packages/runner/src/gate.ts"] };

    it("takes each shape of the table of WT-1012", () => {
      for (const ok of [
        // Rule 1 and the read of the range that fails: as before.
        { ...noJev, proofReason: "user", reviewReason: "user" },
        { ...noJev, range: { ...range, files: null } },
        // Rule 4 with a Jev answer, and with none.
        { ...shape, range },
        pathNoAnswer,
        // No Jev answer: shots with no-jev, skim with merge.
        noAnswer,
        // A Jev answer: output with jev or shots with jev-unsure, skim with merge at any pLight and size.
        merge,
        unsure,
        { ...merge, pLight: 0, codeLines: 5000, skimMaxLines: 0 },
      ]) {
        expect(HandoffShape.safeParse(ok).success, JSON.stringify(ok)).toBe(true);
        expect(StoredHandoffShape.safeParse(ok).success, JSON.stringify(ok)).toBe(true);
      }
    });

    it("refuses merge with no range, merge with a review that is not skim, and merge on the proof axis", () => {
      for (const bad of [
        (({ range: _, ...rest }) => rest)(merge),
        (({ range: _, ...rest }) => rest)(noAnswer),
        { ...merge, review: "light" },
        { ...merge, review: "full" },
        { ...noAnswer, review: "full" },
        { ...merge, proofReason: "merge" },
        { ...merge, proof: "shots", proofReason: "merge" },
        { ...noAnswer, proofReason: "merge" },
      ]) {
        expect(HandoffShape.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
        expect(StoredHandoffShape.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
      }
    });

    it("refuses no-jev on the proof with a review reason other than merge, review-path or no-jev, and a no-jev proof that is not safe or not read", () => {
      for (const bad of [
        { ...noAnswer, review: "light", reviewReason: "jev" },
        { ...noAnswer, review: "skim", reviewReason: "size" },
        { ...noAnswer, proof: "output" },
        { ...noAnswer, model: "jev-latest@1.14.0" },
        { ...noAnswer, skimMaxLines: 50 },
        { ...noAnswer, reviewPaths: null },
        { ...noAnswer, codeLines: null },
        { ...noAnswer, range: { ...range, files: null } },
        // review-path exactly when a path matched.
        { ...noAnswer, reviewPaths: ["a.ts"] },
        { ...pathNoAnswer, reviewPaths: [] },
        { ...pathNoAnswer, reviewPaths: ["b.ts", "a.ts"] },
        { ...noAnswer, proofReason: "user" },
      ]) {
        expect(HandoffShape.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
      }
    });

    it("still reads a stored shape with the reason size, also with a range", () => {
      const skim = { ...shape, review: "skim", reviewReason: "size", reviewPaths: [] };
      expect(StoredHandoffShape.parse(skim)).toEqual(skim);
      expect(StoredHandoffShape.parse({ ...skim, range })).toEqual({ ...skim, range });
      expect(Run.shape.handoffShape.parse(skim)).toEqual(skim);
    });
  });

  it("refuses another value, a probability out of 0 to 1, and a missing key", () => {
    expect(HandoffShape.safeParse({ ...shape, proof: "video" }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, review: "none" }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, proofReason: "guess" }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, pOutput: 1.1 }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, pLight: -0.1 }).success).toBe(false);
    const { model: _, ...noModel } = shape;
    expect(HandoffShape.safeParse(noModel).success).toBe(false);
    const { skimMaxLines: _s, ...noLimit } = shape;
    expect(HandoffShape.safeParse(noLimit).success).toBe(false);
    const { reviewPaths: _p, ...noPaths } = shape;
    expect(HandoffShape.safeParse(noPaths).success).toBe(false);
  });

  it("reads a stored shape with no threshold keys with 0.8 for a Jev answer, and null with none", () => {
    const { outputThreshold: _o, lightThreshold: _l, skimMaxLines: _m, ...old } = shape;
    const { outputThreshold: _so, lightThreshold: _sl, skimMaxLines: _sm, ...oldNoJev } = noJev;
    expect(StoredHandoffShape.parse(old)).toEqual(shape);
    expect(StoredHandoffShape.parse(oldNoJev)).toEqual(noJev);
    expect(StoredHandoffShape.parse({ ...oldNoJev, proofReason: "user", reviewReason: "user" })).toEqual({ ...noJev, proofReason: "user", reviewReason: "user" });
    expect(StoredHandoffShape.parse({ ...shape, outputThreshold: 0.7, lightThreshold: 0.9 })).toEqual({ ...shape, outputThreshold: 0.7, lightThreshold: 0.9 });
    expect(Run.shape.handoffShape.parse(old)).toEqual(shape);
    expect(HandoffShape.safeParse(old).success).toBe(false);
    // The read does not check rule 3: a stored shape does not make its run unreadable. A write does.
    const unsure = { ...shape, proof: "shots", proofReason: "jev-unsure" };
    expect(StoredHandoffShape.safeParse(unsure).success).toBe(true);
    expect(HandoffShape.safeParse(unsure).success).toBe(false);
    expect(UpdateRun.safeParse({ handoffShape: old }).success).toBe(false);
  });

  // A skim shape of the size rule (WT-825), stored before the thresholds (WT-814): the read gives 0.8 on each axis, and
  // the shape is then a shape that the pick can give, also with pLight below the light threshold.
  it("reads a stored skim shape with no threshold keys with 0.8 on each axis", () => {
    const skim = { proof: "output", proofReason: "jev", review: "skim", reviewReason: "size", model: "jev-latest@1.14.0", pOutput: 0.9, pLight: 0.56 };
    const read = { ...skim, outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: null, codeLines: null, testLines: null, maxRounds: null };
    expect(StoredHandoffShape.parse(skim)).toEqual(read);
    expect(Run.shape.handoffShape.parse(skim)).toEqual(read);
    expect(HandoffShape.safeParse({ ...read, reviewPaths: [], codeLines: 30, testLines: 0, maxRounds: 2 }).success).toBe(true);
    expect(HandoffShape.safeParse(skim).success).toBe(false);
  });

  // The range of a handoff run after a merge run (#510 B1).
  it("takes a range with commits after from, at most REVIEW_RANGE_COMMITS_MAX, on a shape that is not the user override", () => {
    const range = { from: "a".repeat(40), to: "b".repeat(40), commits: ["b".repeat(40)], files: ["a.ts"] };
    expect(HandoffShape.parse({ ...shape, range })).toEqual({ ...shape, range });
    expect(HandoffShape.parse({ ...noJev, range })).toEqual({ ...noJev, range });
    expect(StoredHandoffShape.parse({ ...shape, range })).toEqual({ ...shape, range });
    // No key: the review reads the branch against its base.
    expect("range" in StoredHandoffShape.parse(shape)).toBe(false);
    expect(HandoffShape.safeParse({ ...noJev, proofReason: "user", reviewReason: "user", range }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, range: { ...range, to: range.from } }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, range: { ...range, commits: [] } }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, range: { ...range, commits: Array(REVIEW_RANGE_COMMITS_MAX + 1).fill(range.to) } }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, range: { ...range, from: "abc1234" } }).success).toBe(false);
    // files: null when the pick did not read them, and at most REVIEW_RANGE_FILES_MAX.
    expect(HandoffShape.parse({ ...noJev, range: { ...range, files: null } })).toEqual({ ...noJev, range: { ...range, files: null } });
    expect(HandoffShape.safeParse({ ...shape, range: { ...range, files: Array(REVIEW_RANGE_FILES_MAX + 1).fill("a.ts") } }).success).toBe(false);
  });

  // A stored limit stays as it is.
  it("reads a stored shape with no skimMaxLines key with 50 for a Jev answer, and null with none", () => {
    const { skimMaxLines: _m, ...old } = shape;
    const { skimMaxLines: _sm, ...oldNoJev } = noJev;
    const skim = { ...old, review: "skim", reviewReason: "size" };
    expect(StoredHandoffShape.parse(old)).toEqual(shape);
    expect(StoredHandoffShape.parse(skim)).toEqual({ ...skim, skimMaxLines: 50 });
    expect(Run.shape.handoffShape.parse(skim)).toEqual({ ...skim, skimMaxLines: 50 });
    expect(StoredHandoffShape.parse(oldNoJev)).toEqual(noJev);
    expect(StoredHandoffShape.parse({ ...oldNoJev, proofReason: "user", reviewReason: "user" })).toEqual({ ...noJev, proofReason: "user", reviewReason: "user" });
    expect(StoredHandoffShape.parse({ ...skim, skimMaxLines: 120 })).toEqual({ ...skim, skimMaxLines: 120 });
    expect(HandoffShape.safeParse(skim).success).toBe(false);
    expect(UpdateRun.safeParse({ handoffShape: skim }).success).toBe(false);
  });

  // A shape from before WT-845: rule 4 read the merge hold paths and gave hold-path, and the shape has no reviewPaths
  // key. The read gives null, and keeps hold-path.
  it("reads a stored shape with no reviewPaths key with null, and a stored shape with hold-path as it is", () => {
    const { reviewPaths: _p, ...old } = { ...shape, reviewReason: "hold-path" };
    const read = { ...old, reviewPaths: null };
    expect(StoredHandoffShape.parse(old)).toEqual(read);
    expect(Run.shape.handoffShape.parse(old)).toEqual(read);
    const { reviewPaths: _n, ...oldNoJev } = noJev;
    expect(StoredHandoffShape.parse(oldNoJev)).toEqual(noJev);
    const { reviewPaths: _l, ...oldLight } = { ...shape, review: "light", reviewReason: "jev" };
    expect(StoredHandoffShape.parse(oldLight)).toEqual({ ...oldLight, reviewPaths: null });
    // The read keeps the other checks of the pick: hold-path gives full, and only on the review.
    expect(StoredHandoffShape.safeParse({ ...old, review: "light" }).success).toBe(false);
    expect(StoredHandoffShape.safeParse({ ...old, proof: "shots", proofReason: "hold-path" }).success).toBe(false);
    expect(StoredHandoffShape.safeParse({ ...noJev, reviewPaths: [] }).success).toBe(false);
    // A write of a new shape with hold-path is a 400 of the api.
    expect(UpdateRun.safeParse({ handoffShape: read }).success).toBe(false);
    expect(UpdateRun.safeParse({ handoffShape: { ...read, reviewPaths: [] } }).success).toBe(false);
  });

  // A shape from before WT-921 has no round cap: the read gives null, and the claim gives the run the cap of the settings.
  it("reads a stored shape with no maxRounds key with null, and a write needs it", () => {
    const { maxRounds: _r, ...old } = shape;
    const { maxRounds: _sr, ...oldNoJev } = noJev;
    expect(StoredHandoffShape.parse(old)).toEqual({ ...old, maxRounds: null });
    expect(Run.shape.handoffShape.parse(oldNoJev)).toEqual({ ...oldNoJev, maxRounds: null });
    expect(StoredHandoffShape.parse({ ...shape, maxRounds: 0 })).toEqual({ ...shape, maxRounds: 0 });
    expect(HandoffShape.safeParse(old).success).toBe(false);
    expect(UpdateRun.safeParse({ handoffShape: old }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, maxRounds: 0 }).success).toBe(true);
  });

  // A shape from before WT-916 has no line counts: the read gives null. A write with a Jev answer needs them, and a write
  // with no Jev answer has none.
  it("reads a stored shape with no codeLines and no testLines key with null, and a write needs them exactly with a Jev answer", () => {
    const { codeLines: _c, testLines: _t, ...old } = shape;
    expect(StoredHandoffShape.parse(old)).toEqual({ ...old, codeLines: null, testLines: null });
    const { codeLines: _nc, testLines: _nt, ...oldNoJev } = noJev;
    expect(StoredHandoffShape.parse(oldNoJev)).toEqual(noJev);
    expect(HandoffShape.parse(shape)).toEqual(shape);
    expect(HandoffShape.safeParse(old).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, codeLines: null }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, testLines: null }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, codeLines: -1 }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...shape, testLines: 1.5 }).success).toBe(false);
    expect(HandoffShape.safeParse({ ...noJev, codeLines: 40, testLines: 0 }).success).toBe(false);
    expect(StoredHandoffShape.safeParse({ ...noJev, codeLines: 40, testLines: 0 }).success).toBe(false);
  });

  it("UpdateRun takes a shape but not null, and Run takes null", () => {
    expect(UpdateRun.parse({ handoffShape: shape })).toEqual({ handoffShape: shape });
    expect(UpdateRun.safeParse({ handoffShape: null }).success).toBe(false);
    expect(Run.shape.handoffShape.safeParse(null).success).toBe(true);
  });

  it("HandoffOutcome takes counts, nulls for the counts that a shape does not have, and shot-only defects up to the defects", () => {
    const outcome = { sliceBlocking: 2, sliceNonBlocking: 3, regrillBlocking: 1, proofDefects: 2, shotOnlyDefects: 2, rounds: 2 };
    expect(HandoffOutcome.parse(outcome)).toEqual(outcome);
    const light = { ...outcome, sliceBlocking: null, sliceNonBlocking: null, shotOnlyDefects: null };
    expect(HandoffOutcome.parse(light)).toEqual(light);
    expect(UpdateRun.parse({ handoffOutcome: outcome })).toEqual({ handoffOutcome: outcome });
    expect(UpdateRun.safeParse({ handoffOutcome: null }).success).toBe(false);
    expect(Run.shape.handoffOutcome.safeParse(null).success).toBe(true);
    for (const bad of [
      { ...outcome, shotOnlyDefects: 3 },
      { ...outcome, regrillBlocking: null },
      { ...outcome, proofDefects: null },
      { ...outcome, sliceBlocking: -1 },
      { ...outcome, sliceNonBlocking: 1.5 },
      { ...outcome, rounds: null },
      { ...outcome, rounds: -1 },
      { ...outcome, rounds: 1.5 },
    ]) {
      expect(HandoffOutcome.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    const { regrillBlocking: _, ...noRegrill } = outcome;
    expect(HandoffOutcome.safeParse(noRegrill).success).toBe(false);
  });

  // An outcome from before WT-921 has no rounds key: the read gives null. A write needs the rounds.
  it("reads a stored outcome with no rounds key with null, and keeps the shot-only check", () => {
    const old = { sliceBlocking: null, sliceNonBlocking: null, regrillBlocking: 1, proofDefects: 2, shotOnlyDefects: null };
    expect(Run.shape.handoffOutcome.parse(old)).toEqual({ ...old, rounds: null });
    expect(Run.shape.handoffOutcome.parse({ ...old, rounds: 3 })).toEqual({ ...old, rounds: 3 });
    expect(Run.shape.handoffOutcome.safeParse({ ...old, shotOnlyDefects: 3 }).success).toBe(false);
    expect(HandoffOutcome.safeParse(old).success).toBe(false);
    expect(UpdateRun.safeParse({ handoffOutcome: old }).success).toBe(false);
  });

  it("Watch.fullHandoff and the body of POST /watches/:id/full-handoff are a boolean", () => {
    expect(Watch.shape.fullHandoff.safeParse(false).success).toBe(true);
    expect(Watch.shape.fullHandoff.safeParse(null).success).toBe(false);
    expect(SetFullHandoff.parse({ fullHandoff: true })).toEqual({ fullHandoff: true });
    expect(SetFullHandoff.safeParse({}).success).toBe(false);
  });
});
