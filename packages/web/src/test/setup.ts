import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

afterEach(() => {
  cleanup();
  // The chat keeps the minimized boxes in the store, so each test starts with an empty store.
  // A test in the node environment has no store.
  if (typeof localStorage !== "undefined") localStorage.clear();
});
