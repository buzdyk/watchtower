import { Link } from "react-router";
import { BUNDLES_PATH } from "../bundles.ts";

export type SettingsTab = "runner" | "bundles";

const TABS: { key: SettingsTab; label: string; to: string }[] = [
  { key: "runner", label: "Runner", to: "/settings" },
  { key: "bundles", label: "Bundles", to: BUNDLES_PATH },
];

// The tabs of the settings. Each tab is a page with its own URL, so the tabs are links in a nav, not a tablist.
export function SettingsTabs({ current }: { current: SettingsTab }) {
  return (
    <nav aria-label="Settings">
      <ul className="tabs settings-tabs">
        {TABS.map((t) => (
          <li key={t.key}>
            <Link className="tab" to={t.to} aria-current={t.key === current ? "page" : undefined}>
              {t.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
