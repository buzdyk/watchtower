import { z } from "zod";
import type { RequestOptions } from "./client.ts";
import * as s from "./schemas.ts";
import * as settings from "./settings.ts";

// The part of the transport of client.ts that the calls of /teams use.
export type TeamTransport = {
  call: <T extends z.ZodType>(method: string, path: string, schema: T, body?: unknown, options?: RequestOptions) => Promise<z.infer<T>>;
  query: (params: Record<string, string | number | string[] | undefined>) => string;
  id: (value: string) => string;
};

// The reads of /teams: the teams of createClient.
export const teamReads = ({ call, query, id }: TeamTransport) => ({
  // The rows of the teams table, in the order of team. A team token gets only the row of its team. The make is in
  // createTeamWriter.
  list: () => call("GET", "/teams", z.array(s.TeamRow)),
  // The current version of the bundle of the team. 404 when the team has no bundle, or its bundle has no version.
  bundle: (team: s.Team, options?: RequestOptions) =>
    call("GET", `/teams/${id(team)}/bundle`, s.BundleVersion, undefined, options),
  // The reads of the runner settings of the team (ADR 0036). The write is in createSettingsWriter.
  // The current version. 404 when the team has no settings version.
  settings: (team: s.Team, options?: RequestOptions) =>
    call("GET", `/teams/${id(team)}/settings`, settings.SettingsVersion, undefined, options),
  // Newest first.
  settingsVersions: (team: s.Team) => call("GET", `/teams/${id(team)}/settings/versions`, z.array(settings.SettingsVersion)),
  settingsVersion: (team: s.Team, number: number) =>
    call("GET", `/teams/${id(team)}/settings/versions/${number}`, settings.SettingsVersion),
  // The live state of the runner of the team. since: the start of the window of the restarts and the gaps, now - 24 h
  // when not given.
  health: (team: s.Team, params: s.HealthQuery = {}, options?: RequestOptions) =>
    call("GET", `/teams/${id(team)}/health${query(params)}`, s.Health, undefined, options),
});

// The writes of /teams: createTeamWriter.
export const teamWrites = ({ call, id }: Pick<TeamTransport, "call" | "id">) => ({
  // The row of the new team. 409 when the team has a row.
  create: (input: s.TeamCreate) => call("POST", "/teams", s.TeamRow, input),
  // Revokes the tokens of the team and removes its rows. 409 while the team has live work. A second delete gets 404.
  delete: (team: s.Team) => call("DELETE", `/teams/${id(team)}`, s.TeamDeleted),
});
