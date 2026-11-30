import { describe, expect, it } from "vitest";
import { RELEASE_IS, releaseIs } from "./chats.ts";
import { PutPublish, PutRelease, Release, ReleaseTestFailure } from "./releases.ts";

describe("releases", () => {
  const ok = { status: "done", sha: "a".repeat(40), failedStep: null, prs: [{ number: 3, title: "t", url: "https://github.com/o/r/pull/3" }] };
  const commit = { sha: "d".repeat(40), subject: "docs: a typo", url: `https://github.com/o/r/commit/${"d".repeat(40)}` };

  it("takes the end of a release, and no other field in it or in a PR", () => {
    expect(PutRelease.parse(ok)).toEqual({ ...ok, commits: [], prsError: null, testFailures: [] });
    expect(PutRelease.safeParse({ ...ok, finishedAt: "2026-11-01T00:00:00.000Z" }).success).toBe(false);
    expect(PutRelease.safeParse({ ...ok, prs: [{ ...ok.prs[0], issue: "WT-1" }] }).success).toBe(false);
    expect(PutRelease.safeParse({ ...ok, status: "running" }).success).toBe(false);
    expect(PutRelease.safeParse({ ...ok, prs: [{ ...ok.prs[0], number: 0 }] }).success).toBe(false);
  });

  // WT-1154: the API fills the issue of each extraction, so the supervisor sends none.
  it("takes the failed test files of the test phase, with no issue", () => {
    const failure = { package: "api", file: "packages/api/test/a.test.ts", extractionId: "e1" };
    expect(PutRelease.parse({ ...ok, testFailures: [failure] }).testFailures).toEqual([failure]);
    expect(PutRelease.parse({ ...ok, testFailures: [{ ...failure, file: null, extractionId: null }] }).testFailures).toHaveLength(1);
    expect(PutRelease.safeParse({ ...ok, testFailures: [{ ...failure, issue: "WT-1" }] }).success).toBe(false);
    expect(PutRelease.safeParse({ ...ok, testFailures: [{ ...failure, extraction: null }] }).success).toBe(false);
    expect(PutRelease.safeParse({ ...ok, testFailures: [{ ...failure, package: "" }] }).success).toBe(false);
    // A package whose test command did not run keeps notRun: the Ops page tells it from a failed test.
    const notRun = { package: "runner", file: null, extractionId: "e2", notRun: true };
    expect(PutRelease.parse({ ...ok, testFailures: [notRun] }).testFailures).toEqual([notRun]);
    expect(PutRelease.safeParse({ ...ok, testFailures: [{ ...notRun, notRun: false }] }).success).toBe(false);
  });

  // The API fills the issue and the state of the extraction, so that the Ops page tells a filing from a filing that
  // failed, a dropped extraction and no extraction.
  it("gives the failed test files with the issue and the state of the extraction", () => {
    const failure = { package: "api", file: null, extractionId: "e1", issue: null };
    const extraction = { status: "unfiled", filing: false, error: "Linear is down" };
    expect(ReleaseTestFailure.parse({ ...failure, extraction })).toEqual({ ...failure, extraction });
    expect(ReleaseTestFailure.parse({ ...failure, extractionId: null, extraction: null }).extraction).toBeNull();
    expect(ReleaseTestFailure.safeParse(failure).success).toBe(false);
    expect(ReleaseTestFailure.safeParse({ ...failure, extraction: { ...extraction, status: "lost" } }).success).toBe(false);
  });

  it("needs the GitHub PR URL of the number of each PR", () => {
    const url = "https://github.com/o/r/pull/3";
    for (const bad of [
      `${url}/`,
      "http://github.com/o/r/pull/3",
      "https://www.github.com/o/r/pull/3",
      "https://x-access-token:ghp_secret@github.com/o/r/pull/3",
      "ftp://github.com/o/r/pull/3",
      "https://github.com/o/r/pull/4",
      "https://github.com/o/r/pull/33",
      "https://github.com/o/r/issues/3",
      "https://github.com/o/r?x=/pull/3",
      "https://github.com/o/r#/pull/3",
    ]) {
      expect(PutRelease.safeParse({ ...ok, prs: [{ ...ok.prs[0], url: bad }] }).success, bad).toBe(false);
    }
    expect(PutRelease.safeParse({ ...ok, prs: [{ ...ok.prs[0], url }] }).success).toBe(true);
  });

  it("needs failedStep null for a done release", () => {
    expect(PutRelease.safeParse({ ...ok, failedStep: "make up" }).success).toBe(false);
    expect(PutRelease.safeParse({ ...ok, status: "failed", failedStep: "make up" }).success).toBe(true);
    expect(PutRelease.safeParse({ ...ok, status: "failed", failedStep: null }).success).toBe(true);
  });

  it("takes prsError only with no PRs, gives null with no field, and needs text in it", () => {
    const none = { ...ok, prs: [] };
    expect(PutRelease.parse(none).prsError).toBeNull();
    expect(PutRelease.parse({ ...none, prsError: null }).prsError).toBeNull();
    expect(PutRelease.parse({ ...none, prsError: "The release has no PR list." }).prsError).toBe("The release has no PR list.");
    const withPr = PutRelease.safeParse({ ...ok, prsError: "The release has no PR list." });
    expect(withPr.success).toBe(false);
    expect(withPr.error?.issues).toMatchObject([{ path: ["prsError"], message: "a release with prsError has no PRs and no commits" }]);
    const withCommit = PutRelease.safeParse({ ...none, commits: [commit], prsError: "The release has no PR list." });
    expect(withCommit.success).toBe(false);
    expect(withCommit.error?.issues).toMatchObject([{ path: ["prsError"], message: "a release with prsError has no PRs and no commits" }]);
    expect(PutRelease.safeParse({ ...none, prsError: "" }).success).toBe(false);
  });

  it("takes the commits with no PR, and no other field in a commit", () => {
    expect(PutRelease.parse({ ...ok, commits: [commit] }).commits).toEqual([commit]);
    expect(PutRelease.safeParse({ ...ok, commits: [{ ...commit, issue: "WT-1" }] }).success).toBe(false);
    expect(PutRelease.safeParse({ ...ok, commits: [{ ...commit, sha: "abc" }] }).success).toBe(false);
    expect(PutRelease.safeParse({ ...ok, commits: [{ ...commit, url: "not a url" }] }).success).toBe(false);
  });

  describe("PutPublish", () => {
    const url = "https://github.com/o/r/releases/tag/release-1";
    const publish = { tag: "release-1", githubUrl: url, commentedIssues: ["WT-1"], done: true, error: null };

    it("takes a done publish with the tag and the GitHub release URL of the tag", () => {
      expect(PutPublish.parse(publish)).toEqual(publish);
      expect(PutPublish.safeParse({ ...publish, done: false, error: "e", tag: null, githubUrl: null }).success).toBe(true);
    });

    it("needs a GitHub release URL, in the body and in a release", () => {
      for (const bad of [
        "javascript:alert(1)",
        "http://github.com/o/r/releases/tag/release-1",
        "https://x-access-token:ghp_x@github.com/o/r/releases/tag/release-1",
        `${url}/`,
        "https://github.com/o/r/pull/3",
        "https://github.com/o/r/releases/tag/v1",
        "https://github.com/o/r?x=/releases/tag/release-1",
        "https://github.com/o/r#/releases/tag/release-1",
      ]) {
        expect(PutPublish.safeParse({ ...publish, githubUrl: bad }).success, bad).toBe(false);
        expect(Release.shape.githubUrl.safeParse(bad).success, bad).toBe(false);
      }
    });

    it("needs a GitHub URL that ends in the tag", () => {
      for (const other of ["https://github.com/o/r/releases/tag/release-2", "https://github.com/o/r/releases/tag/release-11"]) {
        expect(PutPublish.safeParse({ ...publish, githubUrl: other }).success, other).toBe(false);
        expect(PutPublish.safeParse({ ...publish, githubUrl: other, tag: null, done: false }).success, other).toBe(true);
      }
    });

    it("needs a tag release-<number>", () => {
      for (const bad of ["v1", "release-0", "release-01", "release-1 ", "release-"]) {
        expect(PutPublish.safeParse({ ...publish, tag: bad, done: false }).success, bad).toBe(false);
        expect(Release.shape.tag.safeParse(bad).success, bad).toBe(false);
      }
    });

    it("needs no error, a tag and a GitHub URL for a done publish", () => {
      expect(PutPublish.safeParse({ ...publish, error: "e" }).success).toBe(false);
      expect(PutPublish.safeParse({ ...publish, tag: null }).success).toBe(false);
      expect(PutPublish.safeParse({ ...publish, githubUrl: null }).success).toBe(false);
      expect(PutPublish.safeParse({ ...publish, done: false, tag: null }).success).toBe(true);
      expect(PutPublish.safeParse({ ...publish, done: false, githubUrl: null, error: "e" }).success).toBe(true);
    });
  });

  // The supervisor reads the status of the stored release from the text of the 409. A running supervisor can be older
  // than the api, so this text must not change.
  it("gives the exact text of the 409 of a release that has its report already", () => {
    expect(RELEASE_IS).toBe("the release is ");
    expect(releaseIs("done")).toBe("the release is done");
    expect(releaseIs("not running")).toBe("the release is not running");
  });
});
