import { type MouseEvent, useRef } from "react";
import { Outlet } from "react-router";
import { APP_NAME, useQuestionAlerts } from "../questionAlerts.tsx";
import { StartDraftProvider } from "../startDraft.tsx";
import { LiveSign } from "./LiveSign.tsx";
import { MobileMenu } from "./MobileMenu.tsx";
import { NavLinks } from "./NavLinks.tsx";
import { TeamSwitcher } from "./TeamSwitcher.tsx";

export function Layout() {
  useQuestionAlerts();
  const main = useRef<HTMLElement>(null);
  // The link moves the focus to the page, past the nav. The router owns the URL, so the link does not
  // change its hash. Main can get the focus only until the focus leaves it. A click on text in main thus puts
  // the focus on the body, and the focus checks of the pages read the body as no control with the focus.
  const skip = (event: MouseEvent) => {
    event.preventDefault();
    const target = main.current;
    if (!target) return;
    target.tabIndex = -1;
    // Main also gets a blur when the window loses the focus. Main stays the active element then, so it keeps the
    // tabindex, and gets the focus again when the window gets the focus.
    const leave = () => {
      if (document.activeElement === target) return;
      target.removeAttribute("tabindex");
      target.removeEventListener("blur", leave);
    };
    target.addEventListener("blur", leave);
    target.focus();
  };
  return (
    <StartDraftProvider>
      <a className="skip-link" href="#main" onClick={skip}>
        Skip to main content
      </a>
      <div className="shell">
        <header className="topbar">
          <span className="brand">{APP_NAME}</span>
          <LiveSign />
          <MobileMenu />
        </header>
        <aside className="sidebar">
          <div className="sidebar-head">
            <span className="brand">{APP_NAME}</span>
            <LiveSign />
          </div>
          <TeamSwitcher />
          <nav aria-label="Main">
            <NavLinks />
          </nav>
        </aside>
        <main id="main" className="content" ref={main}>
          <Outlet />
        </main>
      </div>
    </StartDraftProvider>
  );
}
