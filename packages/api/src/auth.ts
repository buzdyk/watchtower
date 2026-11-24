import { createHash, timingSafeEqual } from "node:crypto";
import { isTeamToken, type Team } from "@watchtower/contract";
import { and, eq, isNull } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { first, type Reader } from "./db/index.ts";
import { teamTokens } from "./db/schema.ts";

// The team and the repo of the team token of the request (WT-989). Not set for the global token, or for no token.
export type TokenTeam = { team: Team; repo: string };

declare module "hono" {
  interface ContextVariableMap {
    tokenTeam: TokenTeam;
  }
}

const digest = (value: string) => createHash("sha256").update(value).digest();

// The hex sha256 of a team token: the store keeps only this.
export const teamTokenHash = (token: string) => digest(token).toString("hex");

const unauthorized = { error: "unauthorized" } as const;

// A bearer team token (wtp.<payload>.<secret>) passes when the store has its hash and no revokedAt, and the request
// gets the team of the token in tokenTeam. Another team token gets 401. Any other request compares with the global
// token in constant time, as before. With no global token, the api accepts each request that is not a team token.
export function bearerAuth(db: Reader, token: string | undefined): MiddlewareHandler {
  const expected = token ? digest(`Bearer ${token}`) : undefined;
  return async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const bearer = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
    if (bearer !== undefined && isTeamToken(bearer)) {
      const row = await first(
        db
          .select({ team: teamTokens.team, repo: teamTokens.repo })
          .from(teamTokens)
          .where(and(eq(teamTokens.tokenHash, teamTokenHash(bearer)), isNull(teamTokens.revokedAt)))
          .limit(1),
      );
      if (!row) return c.json(unauthorized, 401);
      c.set("tokenTeam", row);
    } else if (expected && !timingSafeEqual(digest(header), expected)) {
      return c.json(unauthorized, 401);
    }
    await next();
  };
}
