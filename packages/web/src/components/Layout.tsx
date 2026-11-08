import { type MouseEvent, useRef } from "react";
import { Outlet } from "react-router";
import { APP_NAME, useQuestionAlerts } from "../questionAlerts.tsx";
import { StartDraftProvider } from "../startDraft.tsx";
import { MobileMenu } from "./MobileMenu.tsx";
import { NavLinks } from "./NavLinks.tsx";

export function Layout() {
  useQuestionAlerts();
  const main = useRef<HTMLElement>(null);
  // The link moves the focus to the page, past the nav. The router owns the URL, so the link does not
  // change its hash.
  const skip = (event: MouseEvent) => {
    event.preventDefault();
    main.current?.focus();
  };
  return (
    <StartDraftProvider>
      <a className="skip-link" href="#main" onClick={skip}>
        Skip to main content
      </a>
      <div className="shell">
        <header className="topbar">
          <span className="brand">{APP_NAME}</span>
          <MobileMenu />
        </header>
        <aside className="sidebar">
          <span className="brand">{APP_NAME}</span>
          <nav aria-label="Main">
            <NavLinks />
          </nav>
        </aside>
        <main id="main" className="content" ref={main} tabIndex={-1}>
          <Outlet />
        </main>
      </div>
    </StartDraftProvider>
  );
}
