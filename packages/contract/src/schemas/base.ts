import { z } from "zod";

export const Id = z.string().min(1);
// Postgres has no year 0000, so a timestamp in it gives a 500: the schema refuses it.
export const Timestamp = z
  .string()
  .datetime()
  .refine((at) => !at.startsWith("0000-"), "a year from 0001 to 9999");
// The key of a team can have a digit after its first letter, for example AB2-3.
export const IssueKey = z.string().regex(/^[A-Z][A-Z0-9]*-\d+$/, "Linear issue key, for example WT-12");

// The key of a team. Its Linear team is linear_team of its settings, else this key (ADR 0033). The teams of the api
// are the teams that have a runner report (ADR 0033), not a fixed list: the web app reads them from GET /runners.
export const Team = z.string().regex(/^[A-Z][A-Z0-9]*$/);

// The optional team of a list query: only the items of the team. No team: the items of all the teams.
export const TeamFilter = z.object({ team: Team.optional() });
// The key of a blocker. The blocker can be in a team that Watch Tower does not store.
export const BlockerKey = IssueKey;
// The largest value of an integer column of the store (a Postgres integer has 32 bits).
export const INT4_MAX = 2_147_483_647;

// --- Writers -----------------------------------------------------------------

// The request headers of the overseer session (/oversee, ADR 0040). It uses the token of the user, so it marks each
// write. actor: the write is of the overseer. onBehalf: the user picked in chat and the overseer only sent the pick,
// so the write stays of the user. The marker records who acted: it is not a lock.
export const WRITER_HEADERS = { actor: "X-Watchtower-Actor", onBehalf: "X-Watchtower-On-Behalf" } as const;

// How a write came: overseer when the overseer sent it, with WRITER_HEADERS. Null for each other write.
export const Via = z.enum(["overseer"]).nullable();

export type Team = z.infer<typeof Team>;
export type TeamFilter = z.input<typeof TeamFilter>;
export type Via = z.infer<typeof Via>;
