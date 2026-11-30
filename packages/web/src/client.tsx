import { createContext, useContext, type ReactNode } from "react";
import type { BundleWriter, Client, RunnerState, SettingsWriter, TeamWriter, TokenWriter } from "@watchtower/contract";

// The part of the contract client the web app uses. Tests pass a fake with the same shape.
export type WebClient = {
  health: Client["health"];
  questions: Pick<Client["questions"], "list" | "get" | "answer" | "update">;
  runs: Pick<Client["runs"], "create" | "list" | "get" | "stop" | "cancel" | "startNow" | "exchanges" | "labels">;
  // The marks of the user on the exchanges.
  exchanges: Pick<Client["exchanges"], "putMark" | "clearMark">;
  chats: Pick<Client["chats"], "start" | "list" | "get" | "messages" | "send" | "extractions" | "activity" | "startRun" | "close" | "open" | "refreshTitle">;
  watches: Pick<Client["watches"], "create" | "list" | "get" | "extractions" | "asks" | "checks" | "documents" | "done" | "reopen" | "setPr" | "setFullHandoff" | "messages" | "addMessage" | "activity" | "startRun" | "replyRounds" | "path">;
  extractions: Pick<Client["extractions"], "list" | "get" | "file" | "drop" | "chat" | "fixHere" | "unfix">;
  asks: Pick<Client["asks"], "list" | "get" | "done" | "dismiss" | "chat">;
  replies: Pick<Client["replies"], "update">;
  replyRounds: Pick<Client["replyRounds"], "send">;
  reviews: Pick<Client["reviews"], "list">;
  sightings: Pick<Client["sightings"], "list" | "decide">;
  issues: Pick<Client["issues"], "list" | "titles" | "get" | "syncStatus">;
  inProgress: Pick<Client["inProgress"], "list">;
  done: Pick<Client["done"], "list">;
  drafts: Pick<Client["drafts"], "get" | "complete">;
  checkout: Pick<Client["checkout"], "get">;
  disk: Pick<Client["disk"], "get">;
  // GET /runners, DELETE /runner/drain and POST /runner/drain/stop. The contract client has them in runner. The web app
  // has the global token, so each row of GET /runners is a whole RunnerState.
  runners: Pick<Client["runner"], "endDrain" | "stopDrain"> & { list: () => Promise<RunnerState[]> };
  ops: Pick<Client["ops"], "start" | "get">;
  releases: Pick<Client["releases"], "list">;
  stacks: Pick<Client["stacks"], "get">;
  // GET /teams/:team/health: the live state of the runner of a team. Not GET /health of the api.
  teamHealth: Client["teams"]["health"];
  // The reads of the bundles, and the writes of createBundleWriter: only a person writes a bundle (ADR 0034).
  bundles: Pick<Client["bundles"], "list" | "versions" | "version"> & Pick<BundleWriter, "create" | "write" | "setTeam">;
  // The reads of the runner settings of each team, and the write of createSettingsWriter: only a person writes the
  // settings (ADR 0036).
  settings: {
    current: Client["teams"]["settings"];
    versions: Client["teams"]["settingsVersions"];
    version: Client["teams"]["settingsVersion"];
    write: SettingsWriter["write"];
  };
  // The team tokens (docs/team-tokens.md): the list, and the make and the revoke of createTokenWriter. The proxy sends
  // the global token, so the routes work from the web app.
  teamTokens: Client["teamTokens"] & Pick<TokenWriter, "create" | "revoke">;
  // The rows of GET /teams, and the make and the delete of a team from createTeamWriter: createClient has neither, so
  // only a person makes or deletes a team.
  teams: Pick<Client["teams"], "list"> & Pick<TeamWriter, "create" | "delete">;
  feed: Client["feed"];
  metrics: Pick<Client["metrics"], "prs" | "jev">;
};

const ClientContext = createContext<WebClient | null>(null);

export function ClientProvider({ client, children }: { client: WebClient; children: ReactNode }) {
  return <ClientContext value={client}>{children}</ClientContext>;
}

export function useClient(): WebClient {
  const client = useContext(ClientContext);
  if (!client) throw new Error("useClient needs a ClientProvider");
  return client;
}
