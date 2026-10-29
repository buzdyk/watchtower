import { getConfig } from "@testing-library/react";
import { describe, expect, it } from "vitest";

// In a full `pnpm test` all packages run at the same time, so the web tests wait longer than the defaults.
describe("the timeouts of a web test", () => {
  it("gives a web test 15 s by default, as an api test gets", ({ task }) => {
    expect(task.timeout).toBe(15_000);
  });

  it("gives a findBy or a waitFor 5 s", () => {
    expect(getConfig().asyncUtilTimeout).toBe(5_000);
  });
});
