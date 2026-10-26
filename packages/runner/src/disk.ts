import { statfs as fsStatfs } from "node:fs/promises";
import type { DiskSpace } from "@watchtower/contract";

export type StatfsFn = (path: string) => Promise<{ bsize: number; blocks: number; bavail: number }>;

export type DiskPort = {
  // The least free bytes on each disk. Below it on one disk, the runner claims no run and resumes no run.
  minFree: number;
  // Reads the free space of each disk. A disk that the runner cannot read gives its error, not a throw.
  check: () => Promise<DiskSpace[]>;
};

// Docker keeps its images, containers and volumes in /var/lib/docker. The repo, the worktrees and the
// Agent SDK sessions are on the disk of /. The two can be different disks.
export const DISK_PATHS = ["/var/lib/docker", "/"];
export const GIB = 1024 ** 3;
export const MIN_FREE_ENV = "WATCHTOWER_DISK_MIN_FREE_GIB";
const DEFAULT_MIN_FREE_GIB = 5;
// The report carries the limit in bytes as a safe integer, so the limit cannot be more than this.
const MAX_MIN_FREE_GIB = Math.floor(Number.MAX_SAFE_INTEGER / GIB);

export function createDisk({
  minFree,
  paths = DISK_PATHS,
  statfs = fsStatfs,
}: {
  minFree: number;
  paths?: string[];
  statfs?: StatfsFn;
}): DiskPort {
  async function read(path: string): Promise<DiskSpace> {
    try {
      const { bsize, blocks, bavail } = await statfs(path);
      return { path, free: bavail * bsize, size: blocks * bsize, error: null };
    } catch (err) {
      return { path, free: null, size: null, error: (err instanceof Error ? err.message : String(err)) || "unknown error" };
    }
  }
  return { minFree, check: () => Promise.all(paths.map(read)) };
}

// The disks with less free space than minFree. A disk that the runner could not read is not low.
export function lowDisks(disks: DiskSpace[], minFree: number): DiskSpace[] {
  return disks.filter((d) => d.free !== null && d.free < minFree);
}

// The limit in bytes, from WATCHTOWER_DISK_MIN_FREE_GIB. 0 holds no run. Throws on a value that is not a
// number of 0 or more, and on a value with more bytes than a safe integer, which the report cannot carry.
export function minFreeFromEnv(env: NodeJS.ProcessEnv): number {
  const value = env[MIN_FREE_ENV]?.trim();
  if (!value) return DEFAULT_MIN_FREE_GIB * GIB;
  const gib = Number(value);
  const bytes = Math.round(gib * GIB);
  if (!Number.isFinite(gib) || gib < 0 || !Number.isSafeInteger(bytes)) {
    throw new Error(`${MIN_FREE_ENV} must be a number of GiB, from 0 to ${MAX_MIN_FREE_GIB}.`);
  }
  return bytes;
}

export function formatGib(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GiB`;
}
