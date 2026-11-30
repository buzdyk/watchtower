import { act, type BoundFunctions, type queries, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { expect, vi } from "vitest";
import { ApiRequestError, type Ask, type ChangeTopic, type Extraction, type Question, type Run, type Sighting } from "@watchtower/contract";
import { App } from "../App.tsx";
import { type ChangeSignal, type ChangeSource, ChangesProvider } from "../changes.tsx";
import { ClientProvider, type WebClient } from "../client.tsx";
import { TeamContext } from "../team.tsx";
import { CLOCK_MS } from "../useLive.ts";

// A stream of GET /events that the test drives.
export function fakeChanges() {
  const listeners = new Set<(signal: ChangeSignal) => void>();
  const emit = (signal: ChangeSignal) => {
    for (const listener of [...listeners]) listener(signal);
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    ready: () => emit({ kind: "ready" }),
    lost: () => emit({ kind: "lost" }),
    change: (...topics: ChangeTopic[]) => emit({ kind: "change", topics: new Set(topics) }),
    get listeners() {
      return listeners.size;
    },
  } satisfies ChangeSource & Record<string, unknown>;
}

// The stream of each renderApp.
export const changes = fakeChanges();

// The clock goes on by ms, then the stream sends ready: each view loads again. Needs fake timers.
export const reload = (ms = CLOCK_MS) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    changes.ready();
  });

// The rows of the team of a list query, as the api gives them (TeamFilter). No team: all the rows. A row whose team the
// fake cannot tell stays.
const ofTeam = <T,>(rows: T[], team: string | undefined, teamOfRow: (row: T) => string | null): T[] =>
  team === undefined ? rows : rows.filter((row) => [null, team].includes(teamOfRow(row)));

type QuestionsParams = NonNullable<Parameters<WebClient["questions"]["list"]>[0]>;

export function fakeClient(overrides: {
  // The query of the list, so that a test can tell the load of the team from the load of the switcher with no team.
  open?: (params: QuestionsParams) => Promise<Question[]>;
  answered?: () => Promise<Question[]>;
  answer?: WebClient["questions"]["answer"];
  getQuestion?: WebClient["questions"]["get"];
  update?: WebClient["questions"]["update"];
  runs?: WebClient["runs"]["list"];
  // One run. Defaults to a 404: the store has no run with the ID.
  getRun?: WebClient["runs"]["get"];
  createRun?: WebClient["runs"]["create"];
  stopRun?: WebClient["runs"]["stop"];
  cancelRun?: WebClient["runs"]["cancel"];
  startNow?: WebClient["runs"]["startNow"];
  // The closed exchanges of a run and their labels: none by default. putMark and clearMark are not stubbed by default.
  exchanges?: WebClient["runs"]["exchanges"];
  labels?: WebClient["runs"]["labels"];
  putMark?: WebClient["exchanges"]["putMark"];
  clearMark?: WebClient["exchanges"]["clearMark"];
  watches?: WebClient["watches"]["list"];
  getWatch?: WebClient["watches"]["get"];
  // The chats (ADR 0038). getChat defaults to a 404: the store has no chat with the ID.
  chats?: WebClient["chats"]["list"];
  getChat?: WebClient["chats"]["get"];
  startChat?: WebClient["chats"]["start"];
  chatMessages?: WebClient["chats"]["messages"];
  sendChat?: WebClient["chats"]["send"];
  chatExtractions?: WebClient["chats"]["extractions"];
  chatActivity?: WebClient["chats"]["activity"];
  closeChat?: WebClient["chats"]["close"];
  openChat?: WebClient["chats"]["open"];
  startChatRun?: WebClient["chats"]["startRun"];
  refreshChatTitle?: WebClient["chats"]["refreshTitle"];
  createWatch?: WebClient["watches"]["create"];
  doneWatch?: WebClient["watches"]["done"];
  reopenWatch?: WebClient["watches"]["reopen"];
  setWatchPr?: WebClient["watches"]["setPr"];
  setFullHandoff?: WebClient["watches"]["setFullHandoff"];
  startWatchRun?: WebClient["watches"]["startRun"];
  messages?: WebClient["watches"]["messages"];
  addMessage?: WebClient["watches"]["addMessage"];
  activity?: WebClient["watches"]["activity"];
  // The Path of a watch. Defaults to the Path of an open watch on WT-12 with no state, PR or run.
  path?: WebClient["watches"]["path"];
  extractions?: () => Promise<Extraction[]>;
  // The extractions of all the watches. The list with a status gives the ones with that status, in one page.
  allExtractions?: () => Promise<Extraction[]>;
  // The pages of GET /extractions, in place of allExtractions.
  listExtractions?: WebClient["extractions"]["list"];
  fileExtraction?: WebClient["extractions"]["file"];
  dropExtraction?: WebClient["extractions"]["drop"];
  chatExtraction?: WebClient["extractions"]["chat"];
  fixHere?: WebClient["extractions"]["fixHere"];
  unfix?: WebClient["extractions"]["unfix"];
  // One extraction. Without it, the row of allExtractions with the ID.
  getExtraction?: WebClient["extractions"]["get"];
  // The asks of a watch.
  asks?: () => Promise<Ask[]>;
  // The release checks of a watch.
  checks?: WebClient["watches"]["checks"];
  // The Linear documents of the runs of a watch.
  documents?: WebClient["watches"]["documents"];
  // The reply rounds of a watch, newest first.
  replyRounds?: WebClient["watches"]["replyRounds"];
  updateReply?: WebClient["replies"]["update"];
  sendReplyRound?: WebClient["replyRounds"]["send"];
  // The review rounds of a PR, newest first. Defaults to none.
  reviews?: WebClient["reviews"]["list"];
  // The asks of all the watches. The list with a status gives the ones with that status.
  allAsks?: () => Promise<Ask[]>;
  doneAsk?: WebClient["asks"]["done"];
  dismissAsk?: WebClient["asks"]["dismiss"];
  chatAsk?: WebClient["asks"]["chat"];
  // Every question, for a list without a status. Defaults to the open and the answered ones.
  all?: () => Promise<Question[]>;
  // The questions of a list with a run ID.
  ofRun?: WebClient["questions"]["list"];
  // The questions of a list with an issue. Without it, such a list gives the open or the answered ones.
  ofIssue?: WebClient["questions"]["list"];
  sightings?: () => Promise<Sighting[]>;
  decide?: WebClient["sightings"]["decide"];
  // The synced issues, for the suggestion cards and the titles next to the issue keys.
  issues?: WebClient["issues"]["list"];
  // Defaults to no sync yet.
  syncStatus?: WebClient["issues"]["syncStatus"];
  // One synced issue. Defaults to a 404: the store has no row for the key.
  getIssue?: WebClient["issues"]["get"];
  // The watches in progress, for the Scoping, Dev, Handoff and Chats pages.
  inProgress?: WebClient["inProgress"]["list"];
  // The rows of the Done page.
  done?: WebClient["done"]["list"];
  // Defaults to a 404: the issue has no draft.
  getDraft?: WebClient["drafts"]["get"];
  completeDraft?: WebClient["drafts"]["complete"];
  // The state of the primary checkout of the runner of the team. Defaults to no report yet.
  checkout?: WebClient["checkout"]["get"];
  // The free space of the disks of the runner. Defaults to a load that does not end, so the Ops page shows
  // no disk line, and the tests of the checkout line find only its status.
  disk?: WebClient["disk"]["get"];
  // The runner of each team that has a runner report (GET /runners). Defaults to none.
  runners?: WebClient["runners"]["list"];
  // DELETE /runner/drain. Defaults to a call that fails.
  endDrain?: WebClient["runners"]["endDrain"];
  // POST /runner/drain/stop. Defaults to a call that fails.
  stopDrain?: WebClient["runners"]["stopDrain"];
  // GET /health. Defaults to an api that sends no contract version.
  health?: WebClient["health"];
  // The supervisor report and the last op of each action. Defaults to no report and no ops.
  ops?: WebClient["ops"]["get"];
  startOps?: WebClient["ops"]["start"];
  // The releases, newest first.
  releases?: WebClient["releases"]["list"];
  // The last snapshot of the worktree stacks of the host. Defaults to no snapshot yet.
  stacks?: WebClient["stacks"]["get"];
  // The live state of the runner of a team. Defaults to a load that does not end.
  teamHealth?: WebClient["teamHealth"];
  // The pages of GET /feed. Defaults to an empty feed.
  feed?: WebClient["feed"];
  // The merged PRs of GET /metrics/prs. Defaults to none.
  metricsPrs?: WebClient["metrics"]["prs"];
  // The Jev agreement of GET /metrics/jev. Defaults to no rows.
  metricsJev?: WebClient["metrics"]["jev"];
  // The bundles, in name order. Defaults to none.
  bundles?: WebClient["bundles"]["list"];
  // The versions of a bundle, newest first. Defaults to none.
  bundleVersions?: WebClient["bundles"]["versions"];
  // One version. Defaults to a 404.
  bundleVersion?: WebClient["bundles"]["version"];
  createBundle?: WebClient["bundles"]["create"];
  writeBundle?: WebClient["bundles"]["write"];
  setTeamBundle?: WebClient["bundles"]["setTeam"];
  // The current settings version of a team. Defaults to a 404: the team has no version.
  settings?: WebClient["settings"]["current"];
  // The settings versions of a team, newest first. Defaults to none.
  settingsVersions?: WebClient["settings"]["versions"];
  // One settings version. Defaults to a 404.
  settingsVersion?: WebClient["settings"]["version"];
  writeSettings?: WebClient["settings"]["write"];
  // The team tokens, newest first. Defaults to none.
  teamTokens?: WebClient["teamTokens"]["list"];
  createTeamToken?: WebClient["teamTokens"]["create"];
  revokeTeamToken?: WebClient["teamTokens"]["revoke"];
  // DELETE /teams/:team. Defaults to a rejection.
  deleteTeam?: WebClient["teams"]["delete"];
  // The rows of GET /teams. Defaults to a row for each team of runners: the teams of a test are the teams of its runners.
  teams?: WebClient["teams"]["list"];
  createTeam?: WebClient["teams"]["create"];
} = {}) {
  const open = overrides.open ?? ((_: QuestionsParams) => Promise.resolve([]));
  const answered = overrides.answered ?? (() => Promise.resolve([]));
  return {
    health: vi.fn<WebClient["health"]>(overrides.health ?? (() => Promise.resolve({ ok: true as const }))),
    questions: {
      list: vi.fn<WebClient["questions"]["list"]>(async (params = {}) => {
        const rows = await (async () => {
          if (params.runId) return (overrides.ofRun ?? (() => Promise.resolve([])))(params);
          if (params.issue && overrides.ofIssue) return overrides.ofIssue(params);
          if (params.status === "answered") return answered();
          // waits=true gives open questions only (QuestionsQuery).
          if (params.status === "open" || params.waits) return open(params);
          return overrides.all ? overrides.all() : [...(await open(params)), ...(await answered())];
        })();
        return ofTeam(rows, params.team, (q) => q.team);
      }),
      get: vi.fn<WebClient["questions"]["get"]>(
        overrides.getQuestion ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
      answer: vi.fn<WebClient["questions"]["answer"]>(
        overrides.answer ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
      update: vi.fn<WebClient["questions"]["update"]>(
        overrides.update ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
    },
    runs: {
      list: vi.fn<WebClient["runs"]["list"]>(overrides.runs ?? (() => Promise.resolve([]))),
      get: vi.fn<WebClient["runs"]["get"]>(
        overrides.getRun ?? (() => Promise.reject(new ApiRequestError(404, { error: "run not found" }))),
      ),
      create: vi.fn<WebClient["runs"]["create"]>(
        overrides.createRun ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
      stop: vi.fn<WebClient["runs"]["stop"]>(overrides.stopRun ?? (() => Promise.reject(new Error("not stubbed")))),
      cancel: vi.fn<WebClient["runs"]["cancel"]>(overrides.cancelRun ?? (() => Promise.reject(new Error("not stubbed")))),
      startNow: vi.fn<WebClient["runs"]["startNow"]>(overrides.startNow ?? (() => Promise.reject(new Error("not stubbed")))),
      exchanges: vi.fn<WebClient["runs"]["exchanges"]>(overrides.exchanges ?? (() => Promise.resolve([]))),
      labels: vi.fn<WebClient["runs"]["labels"]>(overrides.labels ?? (() => Promise.resolve([]))),
    },
    exchanges: {
      putMark: vi.fn<WebClient["exchanges"]["putMark"]>(overrides.putMark ?? (() => Promise.reject(new Error("not stubbed")))),
      clearMark: vi.fn<WebClient["exchanges"]["clearMark"]>(overrides.clearMark ?? (() => Promise.reject(new Error("not stubbed")))),
    },
    chats: {
      list: vi.fn<WebClient["chats"]["list"]>(async (params) =>
        ofTeam(await (overrides.chats ?? (() => Promise.resolve([])))(params), params?.team, (c) => c.team),
      ),
      get: vi.fn<WebClient["chats"]["get"]>(
        overrides.getChat ?? (() => Promise.reject(new ApiRequestError(404, { error: "chat not found" }))),
      ),
      start: vi.fn<WebClient["chats"]["start"]>(overrides.startChat ?? (() => Promise.reject(new Error("not stubbed")))),
      messages: vi.fn<WebClient["chats"]["messages"]>(overrides.chatMessages ?? (() => Promise.resolve([]))),
      send: vi.fn<WebClient["chats"]["send"]>(overrides.sendChat ?? (() => Promise.reject(new Error("not stubbed")))),
      extractions: vi.fn<WebClient["chats"]["extractions"]>(overrides.chatExtractions ?? (() => Promise.resolve([]))),
      activity: vi.fn<WebClient["chats"]["activity"]>(overrides.chatActivity ?? (() => Promise.resolve([]))),
      close: vi.fn<WebClient["chats"]["close"]>(overrides.closeChat ?? (() => Promise.reject(new Error("not stubbed")))),
      open: vi.fn<WebClient["chats"]["open"]>(overrides.openChat ?? (() => Promise.reject(new Error("not stubbed")))),
      startRun: vi.fn<WebClient["chats"]["startRun"]>(overrides.startChatRun ?? (() => Promise.reject(new Error("not stubbed")))),
      refreshTitle: vi.fn<WebClient["chats"]["refreshTitle"]>(
        overrides.refreshChatTitle ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
    },
    watches: {
      list: vi.fn<WebClient["watches"]["list"]>(async (params) =>
        ofTeam(await (overrides.watches ?? (() => Promise.resolve([])))(params), params?.team, (w) => w.team),
      ),
      get: vi.fn<WebClient["watches"]["get"]>(overrides.getWatch ?? (() => Promise.reject(new Error("not stubbed")))),
      create: vi.fn<WebClient["watches"]["create"]>(
        overrides.createWatch ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
      extractions: vi.fn<WebClient["watches"]["extractions"]>(overrides.extractions ?? (() => Promise.resolve([]))),
      asks: vi.fn<WebClient["watches"]["asks"]>(overrides.asks ?? (() => Promise.resolve([]))),
      checks: vi.fn<WebClient["watches"]["checks"]>(overrides.checks ?? (() => Promise.resolve([]))),
      documents: vi.fn<WebClient["watches"]["documents"]>(overrides.documents ?? (() => Promise.resolve([]))),
      done: vi.fn<WebClient["watches"]["done"]>(
        overrides.doneWatch ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
      reopen: vi.fn<WebClient["watches"]["reopen"]>(
        overrides.reopenWatch ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
      setPr: vi.fn<WebClient["watches"]["setPr"]>(
        overrides.setWatchPr ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
      setFullHandoff: vi.fn<WebClient["watches"]["setFullHandoff"]>(
        overrides.setFullHandoff ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
      startRun: vi.fn<WebClient["watches"]["startRun"]>(
        overrides.startWatchRun ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
      messages: vi.fn<WebClient["watches"]["messages"]>(overrides.messages ?? (() => Promise.resolve([]))),
      addMessage: vi.fn<WebClient["watches"]["addMessage"]>(
        overrides.addMessage ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
      activity: vi.fn<WebClient["watches"]["activity"]>(overrides.activity ?? (() => Promise.resolve([]))),
      replyRounds: vi.fn<WebClient["watches"]["replyRounds"]>(overrides.replyRounds ?? (() => Promise.resolve([]))),
      path: vi.fn<WebClient["watches"]["path"]>(
        overrides.path ??
          (() => Promise.resolve({ from: "2026-10-20T09:00:00.000Z", to: null, issue: { key: "WT-12", spans: [] }, prs: [], runs: [] })),
      ),
    },
    replies: {
      update: vi.fn<WebClient["replies"]["update"]>(overrides.updateReply ?? (() => Promise.reject(new Error("not stubbed")))),
    },
    reviews: {
      list: vi.fn<WebClient["reviews"]["list"]>(overrides.reviews ?? (() => Promise.resolve([]))),
    },
    replyRounds: {
      send: vi.fn<WebClient["replyRounds"]["send"]>(
        overrides.sendReplyRound ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
    },
    extractions: {
      list: vi.fn<WebClient["extractions"]["list"]>(
        overrides.listExtractions ??
          (async ({ status, team } = {}) => {
            const all = ofTeam(await (overrides.allExtractions ?? (() => Promise.resolve([])))(), team, (e) => e.team);
            return { items: status ? all.filter((e) => status.includes(e.status)) : all, next: null };
          }),
      ),
      get: vi.fn<WebClient["extractions"]["get"]>(
        overrides.getExtraction ??
          (async (id) => {
            const row = (await (overrides.allExtractions ?? (() => Promise.resolve([])))()).find((e) => e.id === id);
            if (!row) throw new Error("not stubbed");
            return row;
          }),
      ),
      file: vi.fn<WebClient["extractions"]["file"]>(
        overrides.fileExtraction ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
      drop: vi.fn<WebClient["extractions"]["drop"]>(
        overrides.dropExtraction ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
      chat: vi.fn<WebClient["extractions"]["chat"]>(
        overrides.chatExtraction ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
      fixHere: vi.fn<WebClient["extractions"]["fixHere"]>(
        overrides.fixHere ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
      unfix: vi.fn<WebClient["extractions"]["unfix"]>(
        overrides.unfix ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
    },
    asks: {
      list: vi.fn<WebClient["asks"]["list"]>(async (params = {}) => {
        // The team of the watch or of the chat of the ask, as in the api (ownedByTeam), from the watches and the chats.
        // An ask whose watch or chat is in neither list has no team in the fake, so each team gets it: the api takes the
        // team of the owner, not the prefix of the key of its watch.
        const [watched, open, closed] = await Promise.all([
          overrides.watches?.() ?? [],
          overrides.chats?.({ closed: false }) ?? [],
          overrides.chats?.({ closed: true }) ?? [],
        ]);
        const ownerTeam = (a: Ask) =>
          watched.find((w) => w.id === a.watchId)?.team ?? [...open, ...closed].find((c) => c.id === a.chatId)?.team ?? null;
        const all = ofTeam(await (overrides.allAsks ?? (() => Promise.resolve([])))(), params.team, ownerTeam);
        return params.status ? all.filter((a) => a.status === params.status) : all;
      }),
      // One ask of allAsks. An unknown ID gives a 404.
      get: vi.fn<WebClient["asks"]["get"]>(async (askId) => {
        const found = (await (overrides.allAsks ?? (() => Promise.resolve([])))()).find((a) => a.id === askId);
        if (!found) throw new ApiRequestError(404, { error: "ask not found" });
        return found;
      }),
      done: vi.fn<WebClient["asks"]["done"]>(overrides.doneAsk ?? (() => Promise.reject(new Error("not stubbed")))),
      dismiss: vi.fn<WebClient["asks"]["dismiss"]>(overrides.dismissAsk ?? (() => Promise.reject(new Error("not stubbed")))),
      chat: vi.fn<WebClient["asks"]["chat"]>(overrides.chatAsk ?? (() => Promise.reject(new Error("not stubbed")))),
    },
    sightings: {
      list: vi.fn<WebClient["sightings"]["list"]>(async (params) =>
        ofTeam(await (overrides.sightings ?? (() => Promise.resolve([])))(), params?.team, (s) => s.team),
      ),
      decide: vi.fn<WebClient["sightings"]["decide"]>(
        overrides.decide ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
    },
    issues: {
      list: vi.fn<WebClient["issues"]["list"]>(async (params) =>
        ofTeam(await (overrides.issues ?? (() => Promise.resolve([])))(params), params?.team, (i) => i.team),
      ),
      // From the issues override, so that a test sets its issues once for list and titles.
      titles: vi.fn<WebClient["issues"]["titles"]>(async () =>
        (overrides.issues ? await overrides.issues() : []).map(({ key, title, team }) => ({ key, title, team })),
      ),
      syncStatus: vi.fn<WebClient["issues"]["syncStatus"]>(
        overrides.syncStatus ?? (() => Promise.resolve({ lastSyncAt: null })),
      ),
      get: vi.fn<WebClient["issues"]["get"]>(
        overrides.getIssue ?? (() => Promise.reject(new ApiRequestError(404, { error: "issue not found" }))),
      ),
    },
    inProgress: {
      list: vi.fn<WebClient["inProgress"]["list"]>(async (params) =>
        ofTeam(await (overrides.inProgress ?? (() => Promise.resolve([])))(params), params?.team, (w) => w.team),
      ),
    },
    done: {
      list: vi.fn<WebClient["done"]["list"]>(async (params) =>
        // A done issue row has no team in the fake, so each team gets it: the api takes the team of the issue row, not
        // the prefix of the key.
        ofTeam(await (overrides.done ?? (() => Promise.resolve([])))(params), params?.team, (r) =>
          r.kind === "watch" ? r.watch.team : null,
        ),
      ),
    },
    drafts: {
      get: vi.fn<WebClient["drafts"]["get"]>(
        overrides.getDraft ?? (() => Promise.reject(new ApiRequestError(404, { error: "draft not found" }))),
      ),
      complete: vi.fn<WebClient["drafts"]["complete"]>(
        overrides.completeDraft ?? (() => Promise.reject(new ApiRequestError(404, { error: "draft not found" }))),
      ),
    },
    checkout: {
      get: vi.fn<WebClient["checkout"]["get"]>(overrides.checkout ?? (() => Promise.resolve({ report: null }))),
    },
    disk: {
      get: vi.fn<WebClient["disk"]["get"]>(overrides.disk ?? (() => new Promise(() => {}))),
    },
    runners: {
      list: vi.fn<WebClient["runners"]["list"]>(overrides.runners ?? (() => Promise.resolve([]))),
      endDrain: vi.fn<WebClient["runners"]["endDrain"]>(overrides.endDrain ?? (() => Promise.reject(new Error("not stubbed")))),
      stopDrain: vi.fn<WebClient["runners"]["stopDrain"]>(overrides.stopDrain ?? (() => Promise.reject(new Error("not stubbed")))),
    },
    ops: {
      get: vi.fn<WebClient["ops"]["get"]>(
        overrides.ops ?? (() => Promise.resolve({ supervisor: null, last: { runner: null, pull: null, up: null, release: null } })),
      ),
      start: vi.fn<WebClient["ops"]["start"]>(overrides.startOps ?? (() => Promise.reject(new Error("not stubbed")))),
    },
    releases: {
      list: vi.fn<WebClient["releases"]["list"]>(overrides.releases ?? (() => Promise.resolve([]))),
    },
    stacks: {
      get: vi.fn<WebClient["stacks"]["get"]>(
        overrides.stacks ?? (() => Promise.resolve({ reportedAt: null, error: null, stacks: [] })),
      ),
    },
    teamHealth: vi.fn<WebClient["teamHealth"]>(overrides.teamHealth ?? (() => new Promise(() => {}))),
    feed: vi.fn<WebClient["feed"]>(overrides.feed ?? (() => Promise.resolve({ events: [], next: null }))),
    metrics: {
      prs: vi.fn<WebClient["metrics"]["prs"]>(overrides.metricsPrs ?? (() => Promise.resolve([]))),
      jev: vi.fn<WebClient["metrics"]["jev"]>(overrides.metricsJev ?? (() => Promise.resolve({ extraction: [], handoff: [] }))),
    },
    bundles: {
      list: vi.fn<WebClient["bundles"]["list"]>(overrides.bundles ?? (() => Promise.resolve([]))),
      versions: vi.fn<WebClient["bundles"]["versions"]>(overrides.bundleVersions ?? (() => Promise.resolve([]))),
      version: vi.fn<WebClient["bundles"]["version"]>(
        overrides.bundleVersion ?? (() => Promise.reject(new ApiRequestError(404, { error: "bundle version not found" }))),
      ),
      create: vi.fn<WebClient["bundles"]["create"]>(overrides.createBundle ?? (() => Promise.reject(new Error("not stubbed")))),
      write: vi.fn<WebClient["bundles"]["write"]>(overrides.writeBundle ?? (() => Promise.reject(new Error("not stubbed")))),
      setTeam: vi.fn<WebClient["bundles"]["setTeam"]>(overrides.setTeamBundle ?? (() => Promise.reject(new Error("not stubbed")))),
    },
    settings: {
      current: vi.fn<WebClient["settings"]["current"]>(
        overrides.settings ?? (() => Promise.reject(new ApiRequestError(404, { error: "settings of the team not found" }))),
      ),
      versions: vi.fn<WebClient["settings"]["versions"]>(overrides.settingsVersions ?? (() => Promise.resolve([]))),
      version: vi.fn<WebClient["settings"]["version"]>(
        overrides.settingsVersion ?? (() => Promise.reject(new ApiRequestError(404, { error: "settings version not found" }))),
      ),
      write: vi.fn<WebClient["settings"]["write"]>(overrides.writeSettings ?? (() => Promise.reject(new Error("not stubbed")))),
    },
    teamTokens: {
      list: vi.fn<WebClient["teamTokens"]["list"]>(overrides.teamTokens ?? (() => Promise.resolve([]))),
      create: vi.fn<WebClient["teamTokens"]["create"]>(overrides.createTeamToken ?? (() => Promise.reject(new Error("not stubbed")))),
      revoke: vi.fn<WebClient["teamTokens"]["revoke"]>(overrides.revokeTeamToken ?? (() => Promise.reject(new Error("not stubbed")))),
    },
    teams: {
      list: vi.fn<WebClient["teams"]["list"]>(overrides.teams ?? (async () => teamRowsOf(await (overrides.runners ?? (() => Promise.resolve([])))()))),
      create: vi.fn<WebClient["teams"]["create"]>(overrides.createTeam ?? (() => Promise.reject(new Error("not stubbed")))),
      delete: vi.fn<WebClient["teams"]["delete"]>(overrides.deleteTeam ?? (() => Promise.reject(new Error("not stubbed")))),
    },
  } satisfies WebClient;
}

// A row of GET /teams for each team of the list.
export const teamRowsOf = (list: { team: string }[]) => list.map(({ team }) => ({ team, createdAt: "2026-11-30T08:00:00.000Z" }));

// A component outside the routes of the App, in the context of a team (WT by default).
export function InTeam({ team = "WT", children }: { team?: string; children: ReactNode }) {
  return <TeamContext value={team}>{children}</TeamContext>;
}

export function renderApp(client: WebClient, path = "/") {
  return render(
    <ClientProvider client={client}>
      <ChangesProvider source={changes}>
        <MemoryRouter initialEntries={[path]}>
          <App />
        </MemoryRouter>
      </ChangesProvider>
    </ClientProvider>,
  );
}

// The App at path, and the path and the search of the URL after each change. visited: each path and search in order, so
// a test can tell a direct move from a move through a redirect.
export function viewAt(client: WebClient, path: string): { v: View; at: { current: string; visited: string[] } } {
  const at = { current: "", visited: [] as string[] };
  const Probe = () => {
    const location = useLocation();
    at.current = location.pathname + location.search;
    if (at.visited.at(-1) !== at.current) at.visited.push(at.current);
    return null;
  };
  const v = within(
    render(
      <ClientProvider client={client}>
        <ChangesProvider source={changes}>
          <MemoryRouter initialEntries={[path]}>
            <App />
            <Probe />
          </MemoryRouter>
        </ChangesProvider>
      </ClientProvider>,
    ).container,
  );
  return { v, at };
}

// The queries of the container of one test. A test that passes its timeout goes on after vitest cleans up and
// starts the next test. Through view, the late test finds only its own page, which the cleanup removed. setupUser
// stops its user events. Its fireEvent, act and fake timer calls go on.
// BoundFunctions keeps the types of the query callbacks, which ReturnType<typeof within> loses.
export type View = BoundFunctions<typeof queries>;
export const view = (client: WebClient, path = "/"): View => within(renderApp(client, path).container);

// The Open list of the Chats page after its load, with no chats: the New chat card shows, and no line says that the
// list is empty. The card shows also while the list loads, so the wait is for the end of the load.
export async function findNoOpenChats(v: View) {
  const page = await v.findByRole("region", { name: "Chats" });
  await waitFor(() => expect(within(page).queryByText("Loading…")).not.toBeInTheDocument());
  expect(within(page).getByRole("button", { name: "New chat" })).toBeVisible();
  expect(within(page).queryByRole("list", { name: "Open chats" })).not.toBeInTheDocument();
  expect(within(page).queryByRole("alert")).not.toBeInTheDocument();
  expect(within(page).queryByText("No open chats.")).not.toBeInTheDocument();
}

// A user for one test. Vitest aborts the signal of a test at its timeout, but the body of the test goes on.
// User-event waits for the delay before each key and each pointer action, and sends the action when the wait
// ends. The wait ends when its timer fires and its advanceTimers promise resolves. Here advanceTimers checks
// the signal at the end of the delay, and rejects when the signal is aborted. Thus the late test sends no more
// events into the page of the next test, also when the signal aborts during a delay.
// The timer of the delay starts before options.advanceTimers, so fake timers that advance fire it.
// User-event calls advanceTimers only when the delay is a number, so the options do not accept a null delay.
type UserOptions = NonNullable<Parameters<typeof userEvent.setup>[0]>;
export function setupUser(signal: AbortSignal, options: Omit<UserOptions, "delay"> & { delay?: number } = {}) {
  return userEvent.setup({
    ...options,
    advanceTimers: async (ms) => {
      const delay = new Promise((resolve) => globalThis.setTimeout(resolve, ms));
      await options.advanceTimers?.(ms);
      await delay;
      signal.throwIfAborted();
    },
  });
}
