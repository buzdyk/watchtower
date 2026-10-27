import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { statfsInChild } from "../src/disk.ts";

// The last child of the fake spawn. The test emits its events.
const fake = vi.hoisted(() => ({ child: undefined as unknown as EventEmitter }));

vi.mock("node:child_process", () => ({
  spawn: () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
      unref: vi.fn(),
    });
    fake.child = child;
    return child;
  },
}));

it("rejects the result on the first error of the child, and a second error does not throw", async () => {
  const child = statfsInChild("/");
  // A failed spawn gives "error". A kill() after it can give one more "error".
  fake.child.emit("error", new Error("spawn node ENOENT"));
  child.kill();
  expect(() => fake.child.emit("error", new Error("kill EPERM"))).not.toThrow();
  await expect(child.result).rejects.toThrow("spawn node ENOENT");
  await child.exited;
});
