import { Outlet } from "react-router";
import { MobileMenu } from "./MobileMenu.tsx";
import { NavLinks } from "./NavLinks.tsx";

const APP_NAME = "Watch Tower";

export function Layout() {
  return (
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
      <main className="content">
        <Outlet />
      </main>
    </div>
  );
}
