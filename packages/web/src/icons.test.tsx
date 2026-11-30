import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { render, screen } from "@testing-library/react";
import { RunStatus } from "@watchtower/contract";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoxToggle } from "./components/ChatBox.tsx";
import { CopyButton } from "./components/CopyButton.tsx";
import { IssueIconLink, PrIconLink } from "./components/IconLinks.tsx";
import { MergeVerdict } from "./components/MergeVerdict.tsx";
import { RUN_STATUS_ICONS, RunStatusIcon } from "./components/RunStatusIcon.tsx";
import { MARK_ICONS } from "./pages/LiveWork.tsx";
import { RunHeartbeat, WaitsForCheck } from "./pages/RunCard.tsx";
import { run } from "./test/fixtures.ts";
import { InTeam } from "./test/render.tsx";

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : /(?<!\.test)\.tsx$/.test(e.name) ? [join(dir, e.name)] : [],
  );

// Each lucide icon in the JSX of a file: the names that the file imports from lucide-react, and the local Icon of a
// component that picks one of them.
const iconTags = (text: string) => {
  const names = /import \{([^}]*)\} from "lucide-react"/.exec(text)?.[1];
  if (!names) return [];
  const icons = names
    .split(",")
    .map((n) => n.trim())
    .filter((n) => n && !n.startsWith("type "));
  return [...text.matchAll(/<([A-Z][A-Za-z]*)\b([^>]*)>/g)]
    .filter(([, tag = ""]) => tag === "Icon" || icons.includes(tag))
    .map(([, tag, props]) => ({ tag, props }));
};

// The files whose icons go next to --text-xs: the run count and the heartbeat of a row header, the eye button of a
// box next to its .card-meta line, and the extraction count of a chat card. The marks of the live table on the
// Process page are 14 px too, as the heartbeat icon in the same row.
const SMALL = ["components/ChatBox.tsx", "components/ExtractionCount.tsx", "components/RunStatusIcon.tsx", "pages/LiveWork.tsx", "pages/RunCard.tsx"];
// The files whose icon takes its size from a prop: the caller sets 14 next to --text-xs. This scan does not read the
// callers: expectSmallIcons and expectWatchIcon (test/iconLinks.ts) check the icon size in the tests of the pages.
const BY_PROP = ["components/CopyButton.tsx", "components/IconLinks.tsx"];

describe("icon size and stroke", () => {
  const files = sources(import.meta.dirname).map((file) => ({
    file: relative(import.meta.dirname, file),
    text: readFileSync(file, "utf8"),
  }));
  const withIcons = files.filter(({ text }) => text.includes('from "lucide-react"'));

  it("finds the icons of the components that use lucide-react", () => {
    expect(withIcons.map(({ file }) => file).sort()).toEqual(
      [
        "components/ChatBox.tsx",
        "components/CopyButton.tsx",
        "components/ExtractionCount.tsx",
        "components/IconLinks.tsx",
        "components/NavLinks.tsx",
        "components/RunStatusIcon.tsx",
        "components/StartWatchDialog.tsx",
        "components/TeamSwitcher.tsx",
        "pages/ChatPage.tsx",
        "pages/ChatsPage.tsx",
        "pages/LiveWork.tsx",
        "pages/OpsPage.tsx",
        "pages/RunCard.tsx",
        "components/chat/ChatLog.tsx",
      ].sort(),
    );
    for (const { file, text } of withIcons) expect(iconTags(text).length, file).toBeGreaterThan(0);
  });

  it("gives each icon 14 or 16 px, or the size from its prop", () => {
    for (const { file, text } of withIcons) {
      const size = BY_PROP.includes(file) ? "size" : SMALL.includes(file) ? 14 : 16;
      for (const { tag, props } of iconTags(text)) expect(props, `${file}: <${tag}>`).toContain(`size={${size}}`);
    }
  });

  it("keeps the default stroke width of lucide for all icons", () => {
    for (const { file, text } of files) expect(text, file).not.toMatch(/strokeWidth|absoluteStrokeWidth|stroke-width/);
    // The process diagram sets the stroke of its shapes, not of an icon.
    const css = readFileSync(join(import.meta.dirname, "styles.css"), "utf8");
    expect(css).not.toMatch(/(\.icon|lucide|svg)[^{}]*\{[^}]*stroke-width/);
  });

  it("hides each icon from a screen reader, so the name comes from a label or a text", () => {
    for (const { file, text } of withIcons) {
      for (const { tag, props } of iconTags(text)) expect(props, `${file}: <${tag}>`).toContain('aria-hidden="true"');
    }
  });
});

describe("run status icon", () => {
  it("has a different icon for each run status", () => {
    const icons = RunStatus.options.map((status) => RUN_STATUS_ICONS[status]);
    expect(new Set(icons).size).toBe(RunStatus.options.length);
  });

  it("is the icon of the mark of the live table for the same run status", () => {
    expect(MARK_ICONS.interrupted).toBe(RUN_STATUS_ICONS.interrupted);
    expect(MARK_ICONS.failed).toBe(RUN_STATUS_ICONS.failed);
  });

  it.each(RunStatus.options)("shows the %s icon at 14 px, hidden from a screen reader", (status) => {
    const { container } = render(<RunStatusIcon status={status} />);
    const svg = container.querySelector("svg")!;
    expect(svg).toHaveClass(`run-status-icon-${status}`);
    expect(svg).toHaveAttribute("width", "14");
    expect(svg).toHaveAttribute("aria-hidden", "true");
  });

  it.each([
    ["queued", "lucide-circle-dashed"],
    ["running", "lucide-circle-play"],
    ["waiting", "lucide-circle-question-mark"],
    ["interrupted", "lucide-circle-pause"],
    ["done", "lucide-circle-check"],
    ["failed", "lucide-circle-x"],
  ] as const)("shows the %s status with the %s icon", (status, icon) => {
    const { container } = render(<RunStatusIcon status={status} />);
    expect(container.querySelector("svg")).toHaveClass(icon);
  });
});

describe("copy button size", () => {
  const sha = "1a2b3c4".padEnd(40, "0");

  it("gives the copy icon 14 px in a .card-meta row, next to --text-xs", () => {
    const watch = { prUrl: "https://github.com/o/r/pull/3", prMergedAt: null, doneAt: null };
    const mergeVerdict = { decision: "merge" as const, reasons: [], headSha: sha, at: "2026-10-25T11:00:00Z" };
    render(<MergeVerdict watch={{ ...watch, mergeVerdict }} running={false} />);
    const button = screen.getByRole("button", { name: "Copy SHA" });
    expect(button.closest(".card-meta")).not.toBeNull();
    expect(button.querySelector("svg")).toHaveAttribute("width", "14");
  });

  it("gives the copy icon 16 px in a row at --text-sm", () => {
    const waitsForCheck = { runId: "r0", watchId: "w0", release: { id: "rel1", sha } };
    render(
      <MemoryRouter>
        <InTeam>
          <WaitsForCheck run={run({ kind: "check", issue: null, waitsForCheck })} />
        </InTeam>
      </MemoryRouter>,
    );
    const button = screen.getByRole("button", { name: "Copy SHA" });
    expect(button.closest(".run-held")).not.toBeNull();
    expect(button.querySelector("svg")).toHaveAttribute("width", "16");
  });
});

describe("icon with no text", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-25T12:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("names the heartbeat icon by its state, at 14 px", () => {
    render(<RunHeartbeat run={run({ status: "running", lastHeartbeatAt: "2026-10-25T11:59:20Z" })} />);
    const icon = screen.getByRole("img", { name: "Healthy, last heartbeat 40 seconds ago" });
    expect(icon.querySelector("svg")).toHaveAttribute("width", "14");
  });

  it("names the box toggle by its aria-label, with a 14 px icon next to the --text-xs line of the box", () => {
    render(<BoxToggle open controls="c" describedBy="d" onToggle={() => {}} />);
    const control = screen.getByRole("button", { name: "Minimize" });
    expect(control).toHaveAttribute("aria-label", "Minimize");
    expect(control.querySelector("svg")).toHaveAttribute("width", "14");
  });

  it.each([
    ["copy button", <CopyButton text="x" label="Copy SHA" />, "button", "Copy SHA"],
    ["issue icon link", <IssueIconLink issue="WT-1" />, "link", "Issue WT-1"],
    ["PR icon link", <PrIconLink url="https://github.com/o/r/pull/3" />, "link", "Pull request #3"],
  ] as const)("names the %s by its aria-label, with a 16 px icon", (_name, element, role, label) => {
    render(
      <MemoryRouter>
        <InTeam>{element}</InTeam>
      </MemoryRouter>,
    );
    const control = screen.getByRole(role, { name: label });
    expect(control).toHaveAttribute("aria-label", label);
    expect(control.querySelector("svg")).toHaveAttribute("width", "16");
  });
});
