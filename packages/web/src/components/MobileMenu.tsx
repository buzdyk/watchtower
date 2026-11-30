import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import { NavLinks } from "./NavLinks.tsx";
import { TeamSwitcher } from "./TeamSwitcher.tsx";

const POPUP_ID = "nav-popup";

export function MobileMenu() {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    buttonRef.current?.focus();
  }, []);

  // A change of the page closes the menu, also from a link outside it: the app name in the menu bar, with Enter.
  // Each navigation has a new key, also to the same page.
  const { key } = useLocation();
  useEffect(() => {
    setOpen(false);
  }, [key]);

  useEffect(() => {
    if (!open) return;
    // The first control of the popup gets the focus: the button of the team switcher, then the links.
    popupRef.current?.querySelector<HTMLElement>("button, a")?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!popupRef.current?.contains(target) && !buttonRef.current?.contains(target)) close();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open, close]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="menu-button"
        aria-expanded={open}
        aria-controls={POPUP_ID}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <span aria-hidden="true" className="menu-icon" />
        Menu
      </button>
      <div ref={popupRef} id={POPUP_ID} className="nav-popup" hidden={!open}>
        {/* A new key closes the dialog of the teams each time the menu opens, as for More below. */}
        <TeamSwitcher key={String(open)} onNavigate={close} />
        <nav aria-label="Menu">
          {/* A new key when the menu opens or closes makes new links. Then More is closed each time the menu opens, unless the page is one of its pages. */}
          <NavLinks key={String(open)} onNavigate={close} />
        </nav>
      </div>
    </>
  );
}
