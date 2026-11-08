// The props of a box that scrolls to the side. A keyboard user can focus the box and scroll it with the arrow
// keys, also when the box holds no link or button. The focus outline comes from :focus-visible in styles.css.
// A box that shows only once on a page is a region. A box that can show more than once on a page is a group:
// two regions with the same name are two landmarks that a screen reader user cannot tell apart.
export function scrollBox(label: string, role: "region" | "group" = "group") {
  return { tabIndex: 0, role, "aria-label": label } as const;
}
