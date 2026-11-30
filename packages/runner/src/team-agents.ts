// The AGENTS.md of the bundle of a team (ADR 0034): the code rules of the team. The runner ends the system prompt of
// each turn of its runs with it, as Claude Code adds the AGENTS.md of the repo.

export const TEAM_AGENTS_HEADING = "The AGENTS.md of the team (from the bundle; the AGENTS.md of the repo wins on a conflict):";

// The section of the AGENTS.md of the team: the heading, then the content. None for no content, or for content with
// only whitespace. The AGENTS.md of the repo still applies, and wins on a conflict.
export function teamAgentsLines(agents: string | null | undefined): string[] {
  const content = agents?.trim();
  return content ? [TEAM_AGENTS_HEADING, content] : [];
}
