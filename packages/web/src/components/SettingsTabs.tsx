import { Link } from "react-router";
import { bundlesPath } from "../bundles.ts";
import { teamPath, useTeam } from "../team.tsx";

export type SettingsTab = "runner" | "bundles" | "tokens";

// The paths under the team of the page.
const TABS: { key: SettingsTab; label: string; to: string }[] = [
  { key: "runner", label: "Runner", to: "/settings" },
  { key: "bundles", label: "Bundles", to: "/settings/bundles" },
  { key: "tokens", label: "Tokens", to: "/settings/tokens" },
];

// The tabs of the settings. Each tab is a page with its own URL, so the tabs are links in a nav, not a tablist.
export function SettingsTabs({ current }: { current: SettingsTab }) {
  const team = useTeam();
  return (
    <nav aria-label="Settings">
      <ul className="tabs settings-tabs">
        {TABS.map((t) => (
          <li key={t.key}>
            <Link className="tab" to={teamPath(team, t.to)} aria-current={t.key === current ? "page" : undefined}>
              {t.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

// The head of a page of one bundle: the title Settings, the tabs of the settings with Bundles current, and a link back
// to the list. The title has the look of the h1 of the list, so that the tabs stay at the same position. It is not a
// heading: the h1 of the page is the name of the bundle. Screen readers do not read it: the nav of the tabs has the
// same name.
export function BundlesBack() {
  const team = useTeam();
  return (
    <>
      <p className="settings-title" aria-hidden="true">
        Settings
      </p>
      <SettingsTabs current="bundles" />
      <p className="back-link">
        <Link to={bundlesPath(team)}>
          <span aria-hidden="true">← </span>All bundles
        </Link>
      </p>
    </>
  );
}
