import { act, render } from "@testing-library/react";
import { MemoryRouter, type NavigateFunction, useLocation, useNavigate } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScrollPosition } from "./ScrollPosition.tsx";

// A fake window: the position, and the height that the page can scroll. As a browser, it keeps a scroll in the page.
function fakeWindow() {
  const page = { y: 0, height: 2000 };
  vi.spyOn(window, "scrollY", "get").mockImplementation(() => page.y);
  const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(((_x: number, y: number) => {
    page.y = Math.min(y, page.height);
  }) as typeof window.scrollTo);
  return { page, scrollTo };
}

type Step =
  | ["scroll", number] // The user scrolls.
  | ["height", number] // The page gets a new height: 0 is a page that loads, with its "Loading…" box.
  | ["go" | "replace", string]
  | ["back" | "forward"]
  | ["pop", string, number]; // The browser starts a Back to the path and scrolls, before the router moves.

function app() {
  const w = fakeWindow();
  let navigate!: NavigateFunction;
  const keys = new Map<string, string>();
  const Probe = () => {
    navigate = useNavigate();
    const location = useLocation();
    keys.set(location.pathname, location.key);
    return null;
  };
  render(
    <MemoryRouter initialEntries={["/list"]}>
      <ScrollPosition />
      <Probe />
    </MemoryRouter>,
  );
  const scroll = (y: number) => {
    w.page.y = y;
    window.dispatchEvent(new Event("scroll"));
  };
  const run = ([step, a, b]: Step) =>
    act(() => {
      if (step === "scroll") scroll(a);
      else if (step === "height") w.page.height = a;
      else if (step === "go" || step === "replace") void navigate(a, { replace: step === "replace" });
      else if (step === "pop") {
        window.dispatchEvent(new PopStateEvent("popstate", { state: { key: keys.get(a) } }));
        scroll(b);
      } else void navigate(step === "back" ? -1 : 1);
    });
  return { ...w, run };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ScrollPosition", () => {
  // y: the position after the steps. calls: the calls of scrollTo in the steps.
  it.each<{ name: string; steps: Step[]; y: number; calls: number }>([
    { name: "a link to another path goes to the top", steps: [["scroll", 800], ["go", "/watch"]], y: 0, calls: 1 },
    { name: "a redirect to another path goes to the top", steps: [["scroll", 800], ["replace", "/watch"]], y: 0, calls: 1 },
    {
      name: "Back to a page that shows saved data at once goes to the position that the page had",
      steps: [["scroll", 800], ["go", "/watch"], ["scroll", 300], ["back"]],
      y: 800,
      calls: 2,
    },
    {
      name: "Forward to a page that shows saved data at once goes to the position that the page had",
      steps: [["scroll", 800], ["go", "/watch"], ["scroll", 300], ["back"], ["forward"]],
      y: 300,
      calls: 3,
    },
    {
      name: "Back to a page that loads first stays at the top, also after the load",
      steps: [["scroll", 800], ["go", "/watch"], ["height", 0], ["back"], ["height", 2000]],
      y: 0,
      calls: 2,
    },
    { name: "a change of only the query does not scroll", steps: [["scroll", 800], ["go", "/list?tab=b"]], y: 800, calls: 0 },
    { name: "a change of only the hash does not scroll", steps: [["scroll", 800], ["replace", "/list#path"]], y: 800, calls: 0 },
    {
      name: "Back to only another query does not scroll",
      steps: [["scroll", 800], ["go", "/list?tab=b"], ["scroll", 300], ["back"]],
      y: 300,
      calls: 0,
    },
    {
      name: "a scroll of the browser at the start of a Back does not change the position of the page that the user leaves",
      steps: [["scroll", 800], ["go", "/watch"], ["scroll", 300], ["pop", "/list", 800], ["back"], ["forward"]],
      y: 300,
      calls: 3,
    },
  ])("$name", async ({ steps, y, calls }) => {
    const { page, scrollTo, run } = app();
    for (const step of steps) await run(step);
    expect(page.y).toBe(y);
    expect(scrollTo).toHaveBeenCalledTimes(calls);
  });

  it("does not scroll on the first render: the browser decides", () => {
    const { scrollTo } = app();
    expect(scrollTo).not.toHaveBeenCalled();
  });
});
