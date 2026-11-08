import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(`${root}${path}`, "utf8");

// The patch files that patchedDependencies of pnpm-workspace.yaml names.
function patchPaths(workspace: string): string[] {
  const block = workspace.match(/^patchedDependencies:\n((?:[ \t]+.*\n?)*)/m)?.[1] ?? "";
  return block
    .split("\n")
    .map((line) => line.match(/^\s+[^#\s][^:]*:\s*(\S+)/)?.[1])
    .filter((path): path is string => path !== undefined);
}

// The sources of the COPY lines before the first `RUN pnpm install`.
function copiedBeforeInstall(dockerfile: string): string[] {
  const lines = dockerfile.split("\n");
  const install = lines.findIndex((line) => /^RUN\s+pnpm\s+install\b/.test(line));
  return lines
    .slice(0, install === -1 ? lines.length : install)
    .filter((line) => /^COPY\s/.test(line))
    .flatMap((line) => line.trim().split(/\s+/).slice(1, -1));
}

const brings = (sources: string[], path: string) =>
  sources.some((source) => source === path || path.startsWith(source.endsWith("/") ? source : `${source}/`));

describe("Dockerfile", () => {
  // pnpm install fails with ERR_PNPM_PATCH_NOT_FOUND when a patch file is not in the image.
  it("copies each patch file of pnpm-workspace.yaml before pnpm install", () => {
    const patches = patchPaths(read("pnpm-workspace.yaml"));
    expect(patches).not.toEqual([]);
    const sources = copiedBeforeInstall(read("Dockerfile"));
    expect(patches.filter((path) => !brings(sources, path))).toEqual([]);
  });
});
