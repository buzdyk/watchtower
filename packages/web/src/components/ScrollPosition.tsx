import { useLayoutEffect, useRef } from "react";
import { useLocation, useNavigationType } from "react-router";

// Sets the scroll position of the window on each move: BrowserRouter does not, and <ScrollRestoration> needs a data
// router. A link or a redirect to another path goes to the top. Back or Forward to another path goes to the position
// that the page had, in memory by the key of the location. A page that loads first is short, so it stays at the top.
// On a change of only the query or the hash, on the first render, and with no saved position, it does not scroll.
export function ScrollPosition() {
  const { key, pathname } = useLocation();
  const type = useNavigationType();
  const positions = useRef(new Map<string, number>());
  // The location on the page.
  const shown = useRef({ key, pathname });
  // The last position of the location on the page.
  const y = useRef(0);
  // The key of the location that a Back or a Forward goes to, until the page shows it.
  const popTo = useRef<string | undefined>(undefined);

  useLayoutEffect(() => {
    y.current = window.scrollY;
    // On Back and Forward, the browser can scroll before the page shows the new location. That position is not
    // a position of the old page.
    const onScroll = () => {
      if (popTo.current !== undefined && popTo.current !== shown.current.key) return;
      y.current = window.scrollY;
    };
    // The router keeps the key of a location in the state of its history entry. The entry that the app opened on
    // has no key in its state, and the router gives its location the key "default".
    const onPop = (event: PopStateEvent) => {
      const state: unknown = event.state;
      const to = typeof state === "object" && state !== null && "key" in state ? state.key : undefined;
      popTo.current = typeof to === "string" ? to : "default";
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("popstate", onPop);
    };
  }, []);

  useLayoutEffect(() => {
    const from = shown.current;
    if (from.key === key) return;
    positions.current.set(from.key, y.current);
    shown.current = { key, pathname };
    popTo.current = undefined;
    if (pathname === from.pathname) return;
    if (type !== "POP") window.scrollTo(0, 0);
    else {
      const saved = positions.current.get(key);
      if (saved !== undefined) window.scrollTo(0, saved);
    }
    // The browser can keep the position short of the saved one. A later scroll of the browser gives the event.
    y.current = window.scrollY;
  }, [key, pathname, type]);

  return null;
}
