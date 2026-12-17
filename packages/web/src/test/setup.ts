import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";
import { clearLive } from "../liveCache.ts";

// In a full `pnpm test` 2 packages run at a time, and a findBy or a waitFor of a slow page
// goes past the 1 s default.
configure({ asyncUtilTimeout: 5_000 });

// jsdom has no matchMedia, no scrollIntoView and a scrollTo that only logs an error. The stubs: no media query matches,
// and a scroll does nothing. A test can replace them with vi.spyOn.
if (typeof window !== "undefined") {
  window.matchMedia ??= (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) satisfies MediaQueryList;
  Element.prototype.scrollIntoView ??= () => {};
  window.scrollTo = () => {};
}

afterEach(() => {
  cleanup();
  // useLive saves the last data of each keyed load, so each test starts with no saved data.
  clearLive();
  // The chat keeps the minimized boxes in the store, so each test starts with an empty store.
  // A test in the node environment has no store.
  if (typeof localStorage !== "undefined") localStorage.clear();
});
