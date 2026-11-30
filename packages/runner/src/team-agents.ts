import { TEAM_AGENTS } from "./bundle.ts";

// The AGENTS.md of the bundle of a team (ADR 0034): the code rules of the team. The runner ends the system prompt of
// each turn of its runs with it, as Claude Code adds the AGENTS.md of the repo.

export const TEAM_AGENTS_HEADING = "The AGENTS.md of the team (from the bundle; the AGENTS.md of the repo wins on a conflict):";

// The section of the AGENTS.md of the team: the heading, then the content. None for no content, or for content with
// only whitespace. The AGENTS.md of the repo still applies, and wins on a conflict.
export function teamAgentsLines(agents: string | null | undefined): string[] {
  const content = agents?.trim();
  return content ? [TEAM_AGENTS_HEADING, content] : [];
}

// A subagent does not get the system prompt: the main agent gives it the path of the file that the turn writes to the
// plugin directory (createBundles). None with no plugin directory or with no section.
export function subagentTeamAgentsLines(bundle: string | null, agents: string | null): string[] {
  if (!bundle || teamAgentsLines(agents).length === 0) return [];
  return [`Tell each subagent: the code rules of the team are in ${bundle}/${TEAM_AGENTS}. The AGENTS.md of the repo wins on a conflict.`];
}
