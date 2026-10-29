import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";

// In a full `pnpm test` all packages run at the same time, and a findBy or a waitFor of a slow page
// goes past the 1 s default.
configure({ asyncUtilTimeout: 5_000 });

afterEach(() => {
  cleanup();
  // The chat keeps the minimized boxes in the store, so each test starts with an empty store.
  // A test in the node environment has no store.
  if (typeof localStorage !== "undefined") localStorage.clear();
});
