import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { desc, eq } from "drizzle-orm";
import { makeTeamToken, type TeamToken, type TeamTokenCreated, TeamTokenCreate, type TokenSelf } from "@watchtower/contract";
import { teamTokenHash } from "../auth.ts";
import { type Api, first } from "../db/index.ts";
import { fields, teamTokens } from "../db/schema.ts";
import { forbidden, notFound, now, readBody } from "../http.ts";
import { writerOf } from "../writer.ts";
import { requireTeamRow } from "./teams.ts";

const tokenFields = (({ tokenHash: _, ...rest }) => rest)(fields(teamTokens));
const onlyPerson = () => forbidden("only a person makes and revokes tokens");

// The team tokens (docs/team-tokens.md). Only the global token makes, lists and revokes them: a team token gets
// 403. A token is of a team with a row (POST /teams): else 400. The store keeps the sha256 of each token, and only the answer of the create has the token. The headers of the
// overseer get 403 on the make and the revoke (ADR 0040), and not on the list.
export function teamTokenRoutes(db: Api) {
  return new Hono()
    .use("*", async (c, next) => {
      if (c.get("tokenTeam")) throw forbidden("only the global token makes and revokes tokens");
      await next();
    })
    .post("/", async (c) => {
      if (writerOf(c).marked) throw onlyPerson();
      const { team } = await readBody(c, TeamTokenCreate);
      const token = makeTeamToken({ team });
      const [row] = await db.write(async (tx) => {
        await requireTeamRow(tx, team);
        return tx
          .insert(teamTokens)
          .values({ id: randomUUID(), team, repo: null, tokenHash: teamTokenHash(token), createdAt: now(), revokedAt: null })
          .returning(tokenFields);
      });
      return c.json({ ...row!, token } satisfies TeamTokenCreated, 201);
    })
    // Newest first.
    .get("/", async (c) => {
      const rows = await db.select(tokenFields).from(teamTokens).orderBy(desc(teamTokens.createdAt), desc(teamTokens.seq));
      return c.json(rows satisfies TeamToken[]);
    })
    // Sets revokedAt. A revoked token stays revoked, with its first revokedAt: a second DELETE gives the same row.
    .delete("/:id", async (c) => {
      if (writerOf(c).marked) throw onlyPerson();
      const id = c.req.param("id");
      const row = await db.write(async (tx) => {
        const found = await first(tx.select(tokenFields).from(teamTokens).where(eq(teamTokens.id, id)).limit(1));
        if (!found) throw notFound("team token");
        if (found.revokedAt !== null) return found;
        const [revoked] = await tx.update(teamTokens).set({ revokedAt: now() }).where(eq(teamTokens.id, id)).returning(tokenFields);
        return revoked!;
      });
      return c.json(row satisfies TeamToken);
    });
}

// GET /token: the team of the token of the request. Null for the global token, or for no token.
export function tokenRoutes() {
  return new Hono().get("/", (c) => {
    const token = c.get("tokenTeam");
    return c.json({ team: token?.team ?? null } satisfies TokenSelf);
  });
}
