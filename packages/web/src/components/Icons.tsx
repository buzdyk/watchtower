// Small inline icons. Each icon is decoration: the link or the button around it gives the accessible name.

// A ring with a dot: the issue.
export function IssueIcon() {
  return (
    <svg className="icon" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="8" cy="8" r="2" fill="currentColor" />
    </svg>
  );
}

// Two branches that merge: the pull request.
export function PrIcon() {
  return (
    <svg className="icon" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="4" cy="3.5" r="1.75" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="4" cy="12.5" r="1.75" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="12" cy="12.5" r="1.75" stroke="currentColor" strokeWidth="1.5" />
      <path d="M4 5.25v5.5M12 10.75V6a2 2 0 0 0-2-2H7.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="M9 2.5 7.5 4 9 5.5" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  );
}
