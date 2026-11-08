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
// A box with the focus keeps the props, so a browser does not move the focus to the body when the window gets
// wider. The box checks its width again when it loses the focus.
// The box checks its width at each render, when the box or its first child changes size, and when a font loads.
// The first child of a table box is the table, which is as wide as its content. The text of a code block or of a
// spec has no box of its own that is as wide as the text, so only the check after a font load sees it get wider.
export function useScrollBox<T extends HTMLElement>(label: string, role: "region" | "group" = "group") {
  const [node, setNode] = useState<T | null>(null);
  const [overflows, setOverflows] = useState(false);
  // A render can change the content, so the check has no dependencies.
  useLayoutEffect(() => {
    if (node) setOverflows(scrolls(node));
  });
  useLayoutEffect(() => {
    if (!node) return;
    const check = () => setOverflows(scrolls(node));
    // During a blur, the box does not have the focus. When the window loses the focus, the box keeps it.
    node.addEventListener("blur", check);
    // A new font can make the text of a code block or a spec wider while the box keeps its width.
    const fonts = typeof document.fonts === "undefined" ? null : document.fonts;
    fonts?.addEventListener("loadingdone", check);
    // jsdom has no ResizeObserver.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(check);
    observer?.observe(node);
    if (node.firstElementChild) observer?.observe(node.firstElementChild);
    return () => {
      node.removeEventListener("blur", check);
      fonts?.removeEventListener("loadingdone", check);
      observer?.disconnect();
    };
  }, [node]);
  return { ref: setNode, ...(overflows ? scrollBox(label, role) : {}) };
}

// A box scrolls while its content is wider than the box. A box with the focus keeps its props.
const scrolls = (node: HTMLElement) => node.scrollWidth > node.clientWidth || node === document.activeElement;
