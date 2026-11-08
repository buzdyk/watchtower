import { useLayoutEffect, useState } from "react";

// The props of a box that scrolls to the side. A keyboard user can focus the box and scroll it with the arrow
// keys, also when the box holds no link or button. The focus outline comes from :focus-visible in styles.css.
// A box that shows only once on a page is a region. A box that can show more than once on a page is a group:
// two regions with the same name are two landmarks that a screen reader user cannot tell apart.
export function scrollBox(label: string, role: "region" | "group" = "group") {
  return { tabIndex: 0, role, "aria-label": label } as const;
}

// The props of a box that can scroll to the side: the props of scrollBox only while its content is wider than
// the box. A box with no overflow is not a tab stop, and a screen reader reads its content with no name.
// The box checks its width at each render, and a ResizeObserver tells it when the box or its content changes size.
export function useScrollBox<T extends HTMLElement>(label: string, role: "region" | "group" = "group") {
  const [node, setNode] = useState<T | null>(null);
  const [overflows, setOverflows] = useState(false);
  // A render can change the content, so the check has no dependencies.
  useLayoutEffect(() => {
    if (node) setOverflows(node.scrollWidth > node.clientWidth);
  });
  useLayoutEffect(() => {
    // jsdom has no ResizeObserver.
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setOverflows(node.scrollWidth > node.clientWidth));
    observer.observe(node);
    // The content can get wider while the box keeps its width, for example a table when a font loads.
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, [node]);
  return { ref: setNode, ...(overflows ? scrollBox(label, role) : {}) };
}
