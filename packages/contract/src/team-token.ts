import { type Team, TeamTokenPayload } from "./schemas.ts";

// A team token (WT-989): wtp.<payload>.<secret>. payload: base64url, no padding, of the JSON {"v":1,"team":..,"repo":..}.
// secret: 32 random bytes, base64url. The api stores only the sha256 of the whole token, so a change of the payload
// gives another hash, and the api refuses the token. See docs/team-tokens.md.
export const TEAM_TOKEN_PREFIX = "wtp";

// The code reads in a browser and in Node: btoa and atob, not Buffer.
function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  try {
    return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

// A new token of the team and the repo, with a fresh secret.
export function makeTeamToken({ team, repo }: { team: Team; repo: string }): string {
  const payload = base64url(new TextEncoder().encode(JSON.stringify({ v: 1, team, repo })));
  const secret = base64url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  return `${TEAM_TOKEN_PREFIX}.${payload}.${secret}`;
}

// True when the value has the form of a team token: the api then resolves it by its hash, not as the global token.
export const isTeamToken = (value: string) => value.startsWith(`${TEAM_TOKEN_PREFIX}.`);

// The team and the repo of the payload of a team token, with no call to the api. Undefined for a value that is not a
// team token, or whose payload does not parse. It does not check the secret: only the api does.
export function readTeamToken(token: string): { team: Team; repo: string } | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TEAM_TOKEN_PREFIX || !parts[2]) return undefined;
  const bytes = fromBase64url(parts[1]!);
  if (!bytes) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
  const payload = TeamTokenPayload.safeParse(json);
  return payload.success ? { team: payload.data.team, repo: payload.data.repo } : undefined;
}
