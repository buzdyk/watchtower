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
    .flatMap((line) => line.trim().split(/\s+/).slice(1, -1).filter((word) => !word.startsWith("--")));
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

  // The api and the web app run as the user of the checkout (WT-842): pnpm, the vite cache and tsx write to /app,
  // its node_modules and HOME.
  it("installs the packages as the user of the build args, with a HOME of that user", () => {
    const dockerfile = read("Dockerfile");
    const lines = dockerfile.split("\n");
    const install = lines.findIndex((line) => /^RUN\s+pnpm\s+install\b/.test(line));
    const user = lines.findIndex((line) => line === "USER $WATCHTOWER_UID:$WATCHTOWER_GID");
    expect(dockerfile).toMatch(/^ARG WATCHTOWER_UID=1000$/m);
    expect(dockerfile).toMatch(/^ARG WATCHTOWER_GID=1000$/m);
    expect(dockerfile).toMatch(/^ENV HOME=\/home\/watchtower$/m);
    expect(user).toBeGreaterThan(-1);
    expect(user).toBeLessThan(install);
    // Root makes /app and HOME and gives them to the user, before USER: the user cannot do it.
    const owner = lines.indexOf('RUN mkdir -p /app /home/watchtower && chown "$WATCHTOWER_UID:$WATCHTOWER_GID" /app /home/watchtower');
    expect(owner).toBeGreaterThan(-1);
    expect(owner).toBeLessThan(user);
    const copies = lines.filter((line) => /^COPY\s/.test(line));
    expect(copies.filter((line) => !line.includes("--chown=$WATCHTOWER_UID:$WATCHTOWER_GID"))).toEqual([]);
  });
});
