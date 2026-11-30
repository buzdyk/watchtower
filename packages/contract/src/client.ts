import { z } from "zod";
import * as s from "./schemas.ts";
import * as settings from "./settings.ts";

// Typed client for the Watch Tower API. The web app and the runner use it; the API implements
// the same routes. Every response is parsed, so a drift between the API and the contract fails
// loudly at the caller.

export class ApiRequestError extends Error {
  // raw: the JSON body of the response, also when it is not an ApiError. Undefined when it is not JSON.
  constructor(
    readonly status: number,
    readonly body: s.ApiError | null,
    readonly raw?: unknown,
  ) {
    super(body?.error ?? `HTTP ${status}`);
    this.name = "ApiRequestError";
  }
}

// The API did not answer within the timeout of the request: the timeoutMs of the call, or else the default of the
// client. The API can still have done the request.
export class ApiTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`the API did not answer in ${timeoutMs / 1000} s`);
    this.name = "ApiTimeoutError";
  }
}

// The API answered 2xx, and the client cannot read the body as JSON: for example a body that is not JSON,
// or a response cut off mid-body. The API can still have done the request. cause is the error of res.json().
export class UnreadableBodyError extends Error {
  constructor(
    readonly status: number,
    readonly cause: unknown,
  ) {
    super(`The API answered ${status} with a body that the client cannot read as JSON: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "UnreadableBodyError";
  }
}

// The API gave a run that the contract of the caller cannot read: for example a run kind that is newer than
// the caller. runId is the ID from the raw run, or null when it has no readable ID.
export class UnreadableRunError extends Error {
  constructor(
    readonly runId: string | null,
    readonly raw: unknown,
    readonly parseError: z.ZodError,
  ) {
    super(`The run ${runId ?? "without an ID"} does not parse: ${parseError.message}`);
    this.name = "UnreadableRunError";
  }
}

// The run of the raw JSON, or UnreadableRunError when it does not parse.
function readRun(json: unknown): s.Run | UnreadableRunError {
  const parsed = s.Run.safeParse(json);
  if (parsed.success) return parsed.data;
  const rawId = json !== null && typeof json === "object" ? (json as { id?: unknown }).id : undefined;
  const runId = s.Id.safeParse(rawId);
  return new UnreadableRunError(runId.success ? runId.data : null, json, parsed.error);
}

// The runs of the raw rows, each read with readRun: a row that does not parse goes into unreadable. Both keep the
// order of the rows.
function readRuns(rows: unknown[]): { runs: s.Run[]; unreadable: UnreadableRunError[] } {
  const runs: s.Run[] = [];
  const unreadable: UnreadableRunError[] = [];
  for (const row of rows) {
    const r = readRun(row);
    if (r instanceof UnreadableRunError) unreadable.push(r);
    else runs.push(r);
  }
  return { runs, unreadable };
}

function readRunOrThrow(json: unknown): s.Run {
  const r = readRun(json);
  if (r instanceof UnreadableRunError) throw r;
  return r;
}

export type ClientOptions = {
  // For example http://localhost:8100, or "/_api" behind the web app's dev proxy.
  baseUrl: string;
  token?: string;
  fetch?: typeof fetch;
  // The timeout of each call of this client that has no timeoutMs. Default DEFAULT_TIMEOUT_MS.
  timeoutMs?: number;
};

// The default timeout of a request. No route of the api is long by design, so no call needs more.
export const DEFAULT_TIMEOUT_MS = 30_000;

// timeoutMs stops the request when the API does not answer in time. It replaces the default timeout of the client.
export type RequestOptions = { timeoutMs?: number };

// The team of a route that keeps one state for each team (ADR 0033). Each call has it: the api gives 400 with no team.
export type TeamOption = { team: s.Team };

// The time that live.get waits for the api.
export const LIVE_GET_TIMEOUT_MS = 10_000;

// True for a path of the api from its root that live.get can send. A path that starts with // or with no / can
// leave the api. The feed of GET /events, and each path under it, does not end. fetch and the api change a path with
// %, \, a . or .. segment or a control character or space, for example /./events into /events, so the check
// refuses these paths.
export function isLivePath(path: string): boolean {
  const route = path.split(/[?#]/)[0]!;
  if (/[\x00-\x20\x7f]/.test(path) || /[%\\]/.test(route) || route.split("/").some((s) => s === "." || s === "..")) return false;
  return path.startsWith("/") && !path.startsWith("//") && !/^\/events(?:[/?#]|$)/.test(path);
}

export type Client = ReturnType<typeof createClient>;

// The request functions of a client.
function createTransport({ baseUrl, token, fetch: doFetch = fetch, timeoutMs: defaultTimeoutMs = DEFAULT_TIMEOUT_MS }: ClientOptions) {
  const base = baseUrl.replace(/\/$/, "");

  // Returns the parsed JSON body, or undefined for a 204 response. With read false, a 2xx body is not read
  // and the result is undefined. UnreadableBodyError when a 2xx body is not JSON.
  async function request(
    method: string,
    path: string,
    body?: unknown,
    options: RequestOptions = {},
    read = true,
  ): Promise<unknown> {
    const { timeoutMs = defaultTimeoutMs } = options;
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const signal = AbortSignal.timeout(timeoutMs);
    // The timeout signal is the only signal of the request, so an aborted signal means that the timeout stopped it.
    const timedOut = (err: unknown) => (signal.aborted ? new ApiTimeoutError(timeoutMs) : err);
    const res = await doFetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    }).catch((err: unknown) => {
      throw timedOut(err);
    });
    if (res.status === 204) return undefined;
    if (res.ok && !read) {
      await res.body?.cancel().catch(() => {});
      return undefined;
    }
    // The timeout also stops a body that comes too slowly.
    const json: unknown = await res.json().catch((err: unknown) => {
      if (signal.aborted) throw new ApiTimeoutError(timeoutMs);
      if (res.ok) throw new UnreadableBodyError(res.status, err);
      return null;
    });
    if (!res.ok) {
      const parsed = s.ApiError.safeParse(json);
      throw new ApiRequestError(res.status, parsed.success ? parsed.data : null, json ?? undefined);
    }
    return json;
  }

  async function call<T extends z.ZodType>(
    method: string,
    path: string,
    schema: T,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<z.infer<T>> {
    return schema.parse(await request(method, path, body, options));
  }

  // An array value repeats its key.
  const query = (params: Record<string, string | number | string[] | undefined>) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (Array.isArray(v)) for (const item of v) q.append(k, item);
      else if (v !== undefined) q.set(k, String(v));
    }
    const str = q.toString();
    return str ? `?${str}` : "";
  };

  const id = (value: string) => encodeURIComponent(value);

  return { request, call, query, id };
}

// The writes of the bundles (ADR 0034): a person writes a bundle. createClient has only the reads, so a run cannot write a bundle or set the bundle of a team.
export function createBundleWriter(options: ClientOptions) {
  const { call, id } = createTransport(options);
  return {
    // A bundle with no version. 409 when the name exists.
    create: (input: s.CreateBundle) => call("POST", "/bundles", s.Bundle, input),
    // A new version with exactly the files of the input. 409 when base is not the number of the current version,
    // and when the files are equal to the files of the current version. 413 above BUNDLE_FILE_MAX_BYTES or
    // BUNDLE_VERSION_MAX_BYTES.
    write: (name: string, input: s.WriteBundleVersion) => call("POST", `/bundles/${id(name)}/versions`, s.BundleVersion, input),
    // The team moves to the bundle. 404 when the bundle does not exist.
    setTeam: (team: s.Team, input: s.SetTeamBundle) => call("PUT", `/teams/${id(team)}/bundle`, s.Bundle, input),
  };
}

export type BundleWriter = ReturnType<typeof createBundleWriter>;

// The write of the runner settings of a team (ADR 0036). createClient has only the reads.
export function createSettingsWriter(options: ClientOptions) {
  const { call, id } = createTransport(options);
  return {
    // A new version with the given settings. 409 when base is not the number of the current version, and when the
    // settings are equal to the settings of the current version.
    write: (team: s.Team, input: settings.WriteSettingsVersion) =>
      call("POST", `/teams/${id(team)}/settings/versions`, settings.SettingsVersion, input),
  };
}

export type SettingsWriter = ReturnType<typeof createSettingsWriter>;

// The make and the revoke of the team tokens (docs/team-tokens.md). createClient has only the list, so a run cannot
// make a team token, or revoke one and stop the runner of another team.
export function createTokenWriter(options: ClientOptions) {
  const { call, id } = createTransport(options);
  return {
    // The answer is the only one with the token: the api keeps only its sha256.
    create: (input: s.TeamTokenCreate) => call("POST", "/team-tokens", s.TeamTokenCreated, input),
    // Sets revokedAt. A second revoke gives the same row.
    revoke: (tokenId: string) => call("DELETE", `/team-tokens/${id(tokenId)}`, s.TeamToken),
  };
}

export type TokenWriter = ReturnType<typeof createTokenWriter>;

// The delete of a team. createClient has no delete, so a run cannot delete a team.
export function createTeamWriter(options: ClientOptions) {
  const { call, id } = createTransport(options);
  return {
    // Revokes the tokens of the team and removes its rows. 409 while the team has live work. A second delete gets 404.
    delete: (team: s.Team) => call("DELETE", `/teams/${id(team)}`, s.TeamDeleted),
  };
}

export type TeamWriter = ReturnType<typeof createTeamWriter>;

export function createClient(options: ClientOptions) {
  const { request, call, query, id } = createTransport(options);

  return {
    // GET /health answers when the api runs. contract is the CONTRACT_VERSION of the api. digest is the digest of the
    // runner package of that contract, when the api has one. Both are optional, so that a client can read an api that
    // does not send them. The schema is not in the contract version, and an older client drops digest.
    health: (options?: RequestOptions) =>
      call("GET", "/health", z.object({ ok: z.literal(true), contract: z.string().optional(), digest: z.string().optional() }), undefined, options),
    questions: {
      create: (input: s.CreateQuestion) => call("POST", "/questions", s.Question, input),
      // A decision the agent took without asking: an answered question, with no wakeup.
      record: (input: s.RecordDecision) => call("POST", "/questions/decisions", s.Question, input),
      // waits: only the questions that wait (Question.waits). owner: only the questions of that owner. team: only the
      // questions of the team (TeamFilter).
      list: ({
        waits,
        ...params
      }: { status?: s.QuestionStatus; issue?: string; runId?: string; owner?: s.QuestionOwner; waits?: true; team?: s.Team } = {}) =>
        call("GET", `/questions${query({ ...params, waits: waits && "true" })}`, z.array(s.Question)),
      get: (questionId: string) => call("GET", `/questions/${id(questionId)}`, s.Question),
      answer: (questionId: string, input: s.AnswerQuestion) =>
        call("POST", `/questions/${id(questionId)}/answer`, s.Question, input),
      // Escalates an open question to the user, with the reason. 409 when the question is answered or is already of the
      // user.
      escalate: (questionId: string, input: s.EscalateQuestion) =>
        call("POST", `/questions/${id(questionId)}/escalate`, s.Question, input),
      // Links the ADR of the question, or clears it with null. A new link replaces the old one.
      update: (questionId: string, input: s.UpdateQuestion) =>
        call("PATCH", `/questions/${id(questionId)}`, s.Question, input),
    },
    reviews: {
      create: (input: s.CreateReview) => call("POST", "/reviews", s.Review, input),
      // An empty path rejects here: the query would have no path, and the API would give all the rounds.
      list: async (params: s.ListReviews & { team?: s.Team } = {}) => {
        s.ListReviews.parse(params);
        return call("GET", `/reviews${query(params)}`, z.array(s.Review));
      },
      get: (reviewId: string) => call("GET", `/reviews/${id(reviewId)}`, s.Review),
      addFinding: (reviewId: string, input: s.CreateFinding) =>
        call("POST", `/reviews/${id(reviewId)}/findings`, s.Finding, input),
      close: (reviewId: string, input: s.CloseReview) => call("POST", `/reviews/${id(reviewId)}/close`, s.Review, input),
    },
    findings: {
      get: (findingId: string) => call("GET", `/findings/${id(findingId)}`, s.Finding),
      answer: (findingId: string, input: s.CreateFindingAnswer) =>
        call("POST", `/findings/${id(findingId)}/answers`, s.Finding, input),
      verdict: (findingId: string, input: s.CreateFindingVerdict) =>
        call("POST", `/findings/${id(findingId)}/verdicts`, s.Finding, input),
    },
    // The marks of the user on the exchanges.
    exchanges: {
      // The mark replaces the mark of the exchange. 404 when the exchange does not exist, 409 when it is open.
      putMark: (exchangeId: string, input: s.PutMark) => call("PUT", `/exchanges/${id(exchangeId)}/mark`, s.ExchangeLabel, input),
      // 204, also when the exchange has no mark. 404 when the exchange does not exist.
      clearMark: (exchangeId: string) => call("DELETE", `/exchanges/${id(exchangeId)}/mark`, z.undefined()),
    },
    // The chats (ADR 0038).
    chats: {
      // Starts the chat and its first run, a queued chat run. 400 for a team other than WT with no runner report.
      start: (input: s.CreateChat, options?: RequestOptions) => call("POST", "/chats", s.StartedChat, input, options),
      // The open chats, or the closed ones with closed true. Newest first.
      list: ({ closed, team }: { closed?: boolean; team?: s.Team } = {}) =>
        call("GET", `/chats${query({ closed: closed === undefined ? undefined : String(closed), team })}`, z.array(s.ChatListItem)),
      get: (chatId: string) => call("GET", `/chats/${id(chatId)}`, s.ChatWithRuns),
      // The messages of the chat: the messages of the user and of all its runs. Oldest first.
      messages: (chatId: string) => call("GET", `/chats/${id(chatId)}/messages`, z.array(s.Message)),
      // A user message. It resumes the latest run, now or when its agent gets an Agent SDK session. 409 when the chat
      // is closed.
      send: (chatId: string, input: s.CreateMessage) => call("POST", `/chats/${id(chatId)}/messages`, s.Message, input),
      // Oldest first.
      extractions: (chatId: string) => call("GET", `/chats/${id(chatId)}/extractions`, z.array(s.Extraction)),
      // The activity of all the runs of the chat. Newest first, at most limit rows.
      activity: (chatId: string, params: { limit?: number } = {}) =>
        call("GET", `/chats/${id(chatId)}/activity${query(params)}`, z.array(s.Activity)),
      // An issue list of the agent of the run, in the messages of the chat.
      suggest: (chatId: string, input: s.CreateSuggestion) =>
        call("POST", `/chats/${id(chatId)}/suggestions`, s.Suggestion, input),
      // A new chat run in the chat, for a message that no agent reads. 409 when the chat is closed or has an active
      // run.
      startRun: (chatId: string, input: s.StartChatRun) => call("POST", `/chats/${id(chatId)}/runs`, s.Run, input),
      // Closes the chat. 409 while its run is queued, running or interrupted. A closed chat stays as it is.
      close: (chatId: string) => call("POST", `/chats/${id(chatId)}/close`, s.Chat),
      // Opens a closed chat again. An open chat stays as it is.
      open: (chatId: string) => call("POST", `/chats/${id(chatId)}/open`, s.Chat),
      // The user asks for a new summary title: 202 with the chat. 409 while a request waits, and before the first
      // summary title. A closed chat also takes it.
      refreshTitle: (chatId: string) => call("POST", `/chats/${id(chatId)}/title/refresh`, s.ChatWithRuns),
      // The runner gives the summary title of the chat. 409 when requestedAt is not the request of the chat: a newer
      // request waits, or a title is there.
      setTitle: (chatId: string, input: s.SetChatTitle) => call("POST", `/chats/${id(chatId)}/title`, s.Chat, input),
      // The chats of the team that wait for a summary title: the refresh requests, oldest first, then the chats with no
      // summary title and a message of the main agent, newest first. At most limit, 10 by default.
      pendingTitles: ({ team, limit }: TeamOption & { limit?: number }) =>
        call("GET", `/runner/chat-titles/pending${query({ team, limit })}`, z.array(s.PendingChatTitle)),
    },
    watches: {
      // Starts the watch and its first run. 409 when the issue has a watch that is not done or an active run,
      // and for a dev run when the issue is not in Todo or In Progress. team: the team of the watch when the store has
      // no row of the issue. The team of a row wins over it.
      create: (input: s.CreateWatch, { team, ...options }: RequestOptions & { team?: s.Team } = {}) =>
        call("POST", `/watches${query({ team })}`, s.StartedWatch, input, options),
      // Newest first.
      // See WatchListQuery. An empty issues sends no filter, so the api gives all the watches.
      list: ({ issues = [], ...params }: { issue?: string; issues?: string[]; team?: s.Team } = {}) =>
        call("GET", `/watches${query({ ...params, issues: issues.join(",") || undefined })}`, z.array(s.Watch)),
      get: (watchId: string) => call("GET", `/watches/${id(watchId)}`, s.WatchWithRuns),
      // The facts of the runs of the watch created before the run before, oldest first (Digest). 404 when the run is
      // not in the watch.
      digest: (watchId: string, { before }: { before: string }) =>
        call("GET", `/watches/${id(watchId)}/digest${query({ before })}`, s.Digest),
      // The same watch, with its runs read one at a time: a run that does not parse goes into unreadable, and the
      // other runs stay in watch.runs, in the order of the API. The other fields of the watch parse as in get. For a
      // caller that must go on past a run that a newer contract wrote.
      getReadable: async (watchId: string): Promise<{ watch: s.WatchWithRuns; unreadable: UnreadableRunError[] }> => {
        const raw = s.WatchWithRuns.extend({ runs: z.array(z.unknown()) }).parse(await request("GET", `/watches/${id(watchId)}`));
        const { runs, unreadable } = readRuns(raw.runs);
        return { watch: { ...raw, runs }, unreadable };
      },
      // The user ends the watch. 409 while a run of the watch is queued, running, waiting or interrupted, a
      // question of one of its runs is open (not of a stopped run), a review of one of its runs has an open
      // finding (not of a stopped reviewer run), a message waits for the agent, an answer waits for its run, or an extraction is unfiled. A chat does not wait for
      // a message or an answer: the api closes their wakeups.
      done: (watchId: string) => call("POST", `/watches/${id(watchId)}/done`, s.Watch),
      // The user opens a done watch again. An open watch stays as it is. 409 when another watch on the issue
      // is not done.
      reopen: (watchId: string) => call("POST", `/watches/${id(watchId)}/reopen`, s.Watch),
      // Sets the pull request of the watch. A new URL replaces the PR and prOpenedAt: openedAt, else the time
      // of the call. A new PR also sets prMergedAt and mergeDoneAt back to null. A new URL of the same PR, and
      // the same URL again, keep them.
      setPr: (watchId: string, input: s.SetWatchPr) => call("POST", `/watches/${id(watchId)}/pr`, s.Watch, input),
      // Sets or clears the fullHandoff flag of the watch (ADR 0031). A done watch takes it too. The same value again
      // writes nothing.
      setFullHandoff: (watchId: string, input: s.SetFullHandoff) =>
        call("POST", `/watches/${id(watchId)}/full-handoff`, s.Watch, input),
      // The runner saw the merge of the PR at prUrl. Sets prMergedAt, and marks the watch done after the
      // checks of Mark done. blocked: the check that failed. The merge marks a watch done only once. When
      // prUrl is not the PR of the watch, the call writes nothing.
      merged: (watchId: string, input: s.MergedWatch) =>
        call("POST", `/watches/${id(watchId)}/merged`, s.MergedWatchResult, input),
      // The runner saw the PR at prUrl closed with no merge (closed), or open again after a close (open). closed sets
      // closedAt of the PR in the PR log of the watch once, open sets it back to null. 404 when the log of the watch
      // has no row of the PR.
      prState: (watchId: string, input: s.SetWatchPrState) =>
        call("POST", `/watches/${id(watchId)}/pr-state`, s.WatchPr, input),
      // The done watches of the team whose current PR has a row in the PR log with no mergedAt and no closedAt, the
      // oldest watch first.
      unsettledPrs: ({ team }: TeamOption) => call("GET", `/watches/unsettled-prs${query({ team })}`, z.array(s.UnsettledPr)),
      // The Path of the watch: a lane for its issue, each PR and each run, with the time in each state. 404 for an
      // unknown watch.
      path: (watchId: string) => call("GET", `/watches/${id(watchId)}/path`, s.WatchPath),
      // The runner stores the verdict of its merge check on the watch. The API sets its time. When prUrl is not the
      // PR of the watch, the call writes nothing and returns the watch.
      mergeVerdict: (watchId: string, input: s.PutMergeVerdict) =>
        call("PUT", `/watches/${id(watchId)}/merge-verdict`, s.Watch, input),
      // A new run in the watch. 409 when the watch is done or has an active run, and for a dev
      // run when the watch has no issue or its issue is not in Todo or In Progress. 400 when the
      // watch is an ops watch.
      startRun: (watchId: string, input: s.StartWatchRun) =>
        call("POST", `/watches/${id(watchId)}/runs`, s.Run, input),
      // The messages of the watch: the messages of the user and of all its runs. Oldest first.
      messages: (watchId: string) => call("GET", `/watches/${id(watchId)}/messages`, z.array(s.Message)),
      // A user message. It resumes the latest run, now or when its agent gets an Agent SDK session.
      // 409 when the watch is done or is an ops watch.
      addMessage: (watchId: string, input: s.CreateMessage) =>
        call("POST", `/watches/${id(watchId)}/messages`, s.Message, input),
      // The activity of all the runs of the watch. Newest first, at most limit rows.
      activity: (watchId: string, params: { limit?: number } = {}) =>
        call("GET", `/watches/${id(watchId)}/activity${query(params)}`, z.array(s.Activity)),
      // Oldest first.
      extractions: (watchId: string) =>
        call("GET", `/watches/${id(watchId)}/extractions`, z.array(s.Extraction)),
      // Oldest first.
      asks: (watchId: string) => call("GET", `/watches/${id(watchId)}/asks`, z.array(s.Ask)),
      // The checks that the runs of the watch recorded, and the checks of its check run. Oldest first.
      checks: (watchId: string) => call("GET", `/watches/${id(watchId)}/checks`, z.array(s.Check)),
      // The Linear documents of each run of the watch. Newest updatedAt first.
      documents: (watchId: string) => call("GET", `/watches/${id(watchId)}/documents`, z.array(s.RunDocument)),
      // The runner drops the waiting checks of the watch, and gets the checks that became dropped. When prUrl is not
      // the PR of the watch, or the reason is closed and the watch is open, the call writes nothing and returns [].
      dropChecks: (watchId: string, input: s.DropChecks) =>
        call("POST", `/watches/${id(watchId)}/checks/drop`, z.array(s.Check), input),
      // Newest first.
      replyRounds: (watchId: string) =>
        call("GET", `/watches/${id(watchId)}/reply-rounds`, z.array(s.ReplyRound)),
    },
    asks: {
      // The asks, of all the teams or of the team (AskListQuery). Newest first.
      list: (params: { status?: s.AskStatus; team?: s.Team } = {}) => call("GET", `/asks${query(params)}`, z.array(s.Ask)),
      // One ask. 404 for an unknown ID.
      get: (askId: string) => call("GET", `/asks/${id(askId)}`, s.Ask),
      // An open ask on the watch of the run.
      record: (input: s.RecordAsk) => call("POST", "/asks", s.Ask, input),
      done: (askId: string) => call("POST", `/asks/${id(askId)}/done`, s.Ask),
      dismiss: (askId: string) => call("POST", `/asks/${id(askId)}/dismiss`, s.Ask),
      // Starts a chat about an open ask, or gives the chat that the ask has. The ask stays as it is.
      chat: (askId: string) => call("POST", `/asks/${id(askId)}/chat`, s.ChatOfItem),
    },
    searches: {
      // A search of the web on the watch of the run. 409 when the run ended.
      record: (input: s.RecordSearch) => call("POST", "/searches", s.Search, input),
    },
    checks: {
      // A waiting release check on the watch of the run (ADR 0024).
      record: (input: s.RecordCheck) => call("POST", "/checks", s.Check, input),
      // One item for each watch with a PR and at least one waiting check, for the merged-PR poll of the runner.
      waiting: () => call("GET", "/checks/waiting", z.array(s.WaitingChecks)),
      // The result of the check run. 409 for a check that is not running or not of the run.
      result: (checkId: string, input: s.RecordCheckResult) =>
        call("POST", `/checks/${id(checkId)}/result`, s.Check, input),
    },
    // A GET on any route of the api but the feed of GET /events, which does not end. path: a path of the api from
    // its root, such as "/releases". The body is not parsed. ApiTimeoutError after LIVE_GET_TIMEOUT_MS.
    live: {
      get: (path: string) => {
        if (!isLivePath(path)) throw new Error(`not a path of the api for live_get: ${path}`);
        return request("GET", path, undefined, { timeoutMs: LIVE_GET_TIMEOUT_MS });
      },
    },
    // A page of the events feed: the open questions first, then the events, newest first. Its next is the before of
    // the page after it.
    feed: (params: { before?: string; limit?: number; actor?: s.Actor; team?: s.Team } = {}) =>
      call("GET", `/feed${query(params)}`, s.FeedPage),
    extractions: {
      // The extractions of all the watches, in the order of ExtractionListQuery. With a limit, a page of at most
      // limit rows. Its next is the cursor of the page after it. An empty status sends no status, as no status
      // does: the api gives all statuses.
      list: ({ status = [], ...params }: { status?: s.ExtractionStatus[]; limit?: number; cursor?: string; team?: s.Team } = {}) =>
        call("GET", `/extractions${query({ ...params, status: status.join(",") || undefined })}`, s.ExtractionPage),
      // An unfiled extraction on the watch of the run.
      record: (input: s.RecordExtraction) => call("POST", "/extractions", s.Extraction, input),
      get: (extractionId: string) => call("GET", `/extractions/${id(extractionId)}`, s.Extraction),
      // Makes a file-extraction wakeup. The runner creates the Linear issue. No run starts. With then
      // (Scope or Dev), the link starts a watch on the new issue.
      file: (extractionId: string, input: s.FileExtraction = {}) =>
        call("POST", `/extractions/${id(extractionId)}/file`, s.Extraction, input),
      drop: (extractionId: string) => call("POST", `/extractions/${id(extractionId)}/drop`, s.Extraction),
      // Starts a chat about an unfiled extraction, or gives the chat that the extraction has. The extraction stays
      // as it is.
      chat: (extractionId: string) => call("POST", `/extractions/${id(extractionId)}/chat`, s.ChatOfItem),
      // Links the Linear issue of a filing extraction: the extraction is then filed. 409 when no filing waits.
      // After Scope or Dev, the watch on the issue starts, once.
      link: (extractionId: string, input: s.LinkExtraction) =>
        call("POST", `/extractions/${id(extractionId)}/link`, s.Extraction, input),
      // Stores the error and ends the filing of the wakeup. The user can then file the extraction again
      // or drop it.
      fail: (extractionId: string, input: s.FailExtraction) =>
        call("POST", `/extractions/${id(extractionId)}/fail`, s.Extraction, input),
      // Writes a user message to the watch: the latest run of the watch fixes the extraction in its
      // worktree. The extraction is then fixing.
      fixHere: (extractionId: string) => call("POST", `/extractions/${id(extractionId)}/fix-here`, s.Extraction),
      // The fix did not come. The fixing extraction is then unfiled again.
      unfix: (extractionId: string) => call("POST", `/extractions/${id(extractionId)}/unfix`, s.Extraction),
      // The agent pushed the fix. The extraction is then fixed, with the commit.
      // fix_extraction does not call it after the merge of the PR of the watch: the fix is not in the PR.
      fixed: (extractionId: string, input: s.FixedExtraction) =>
        call("POST", `/extractions/${id(extractionId)}/fixed`, s.Extraction, input),
      // The unfiled extractions of the team with no hint for the question, oldest first.
      pendingHints: (question: string, team: s.Team) =>
        call("GET", `/extractions/hints/pending${query({ question, team })}`, z.array(s.PendingExtractionHint)),
      addHint: (extractionId: string, input: s.CreateExtractionHint) =>
        call("POST", `/extractions/${id(extractionId)}/hints`, s.ExtractionHint, input),
    },
    runs: {
      // A new run in the watch. 409 when the watch is done, when the watch or its issue has an active run, and for
      // a dev run when its issue is not in Todo or In Progress.
      create: (input: s.CreateRun) => call("POST", "/runs", s.Run, input),
      // Newest first. With team: only the runs of the watches of the team.
      list: (params: s.RunListQuery = {}) => call("GET", `/runs${query(params)}`, z.array(s.Run)),
      // The same list, read one run at a time: a run that does not parse goes into unreadable, and the other
      // runs stay in runs, in the order of the API. For a caller that must go on past a run that a newer
      // contract wrote.
      listReadable: async (
        params: s.RunListQuery = {},
      ): Promise<{ runs: s.Run[]; unreadable: UnreadableRunError[] }> => {
        const rows = z.array(z.unknown()).parse(await request("GET", `/runs${query(params)}`));
        return readRuns(rows);
      },
      // UnreadableRunError when the run does not parse.
      get: async (runId: string): Promise<s.Run> => readRunOrThrow(await request("GET", `/runs/${id(runId)}`)),
      // The oldest queued run, now running. Null on a 204: no run is queued. UnreadableRunError when the run does
      // not parse. UnreadableBodyError when the body is not JSON. Without kind: never an ops run (the runner).
      // kind ops: only an ops run (the supervisor). runner: the turn of the claimed run is of this process. team:
      // only a run of a watch of the team. forced: only a forced run, for the forced slot of the runner. Without it,
      // the forced runs come first. chat: only a chat run. Without it, never a chat run. skipDev: no dev run that is
      // not forced.
      claim: async ({ forced, chat, skipDev, ...params }: s.ClaimQuery): Promise<s.Run | null> => {
        const json = await request(
          "POST",
          `/runs/claim${query({ ...params, forced: forced ? "true" : undefined, chat: chat ? "true" : undefined, skipDev: skipDev ? "true" : undefined })}`,
        );
        if (json === undefined) return null;
        return readRunOrThrow(json);
      },
      // Fails a run that the caller cannot read, for example after an UnreadableRunError. The response
      // holds the same run, so the client does not read it.
      failUnreadable: async (runId: string, error: string): Promise<void> => {
        await request("PATCH", `/runs/${id(runId)}`, { status: "failed", error } satisfies s.UpdateRun, {}, false);
      },
      // A change to running also sets the heartbeat. 409 when the input sets a running run running, or when
      // it sets the run active and the watch is done or another run of the watch or of its issue is active.
      // For an ops run, also 409 when another ops run is active. A change to running of a check run gets 409
      // when another check run is running, waiting or interrupted. A change to waiting gets 409 when the run is
      // not running, for example interrupted or done. On a waiting run, it changes nothing: a retry gets 200. A
      // change to waiting, done or failed with a runner gets 409 when the turn of the run is of another runner,
      // or when the run is interrupted. On a stopped run, a body with status or error gets 409 RUN_IS_STOPPED,
      // before the check of the runner. A body with handoffShape gets 409 on a run that is not a handoff run, on
      // a run that has another shape, on a run that is stopped or is not running, also a waiting run, and, with
      // a runner, on a run whose turn is of another runner. The same shape again is a retry: 200, and the shape
      // does not change. A body with handoffOutcome gets the same 409 answers, with no 409 for a stored outcome: a
      // second outcome replaces the first. It also gets 409 HANDOFF_SHAPE_NOT_SET on a handoff run with no shape, and
      // 400 when its nulls do not fit the shape: sliceBlocking and sliceNonBlocking are null only in a light or a skim
      // review, and shotOnlyDefects is null in an output proof.
      // A body with handedBack gets 409 on a run that is not a handoff run, without a status on a run
      // that is not running, and, with a runner, on a run whose turn is of another runner.
      // A change to done of a dev run with no runner gets 409 DEV_RUN_DONE_NEEDS_PR when the run has no PR after the
      // write: a prUrl in the same body counts. A clear of the PR of a done dev run with no runner gets the same 409.
      // A change to running with wakeupIds gives the wakeups that the turn delivers, wakeupId first: the input of the
      // exchange and the queue time of the turn come from them only. 400 without wakeupId, or when the first ID is not
      // wakeupId. The api ignores an ID that is not a pending wakeup of the run.
      // A body with closeQuestions and status failed answers each open question of the run with that text, from
      // watchtower, with no wakeup. 400 with another status or with no status.
      // UnreadableRunError when the run of a 2xx does not parse: the api did the write.
      update: async (runId: string, input: s.UpdateRun): Promise<s.Run> =>
        readRunOrThrow(await request("PATCH", `/runs/${id(runId)}`, input)),
      // The bundle version (ADR 0034) and the settings version (ADR 0036) that the running turn of the runner loaded,
      // before its query starts. settingsVersionId null: the turn used the defaults. 409 RUN_IS_NOT_RUNNING when the
      // run is not running, and RUN_TURN_OF_OTHER_RUNNER when its turn is of another runner. 400 for a version that
      // does not exist.
      setBundle: (
        runId: string,
        input: { bundleVersionId: string; settingsVersionId?: string | null; runner: string },
        options?: RequestOptions,
      ) =>
        call("PATCH", `/runs/${id(runId)}`, s.Run, input satisfies s.UpdateRun, options),
      // The runner stopped before the turn of the running run ended. The run is interrupted and gets a
      // runner-restarted wakeup, or is failed after INTERRUPT_LIMIT of them in a row. The fail answers each open
      // question of the run, from watchtower, with no wakeup. With resumeAt, the turn ended at a Claude usage limit:
      // the wakeup is usage-limit, due at resumeAt, and the run does not fail. With drained, the agent stopped at a
      // safe point for a drain: the wakeup is drained, and the run does not fail.
      // 409 RUN_IS_STOPPED when the user stopped the run. 409 when the run is not running, or, with a runner, when
      // the turn of the run is of another runner.
      // UnreadableRunError when the run of a 2xx does not parse: the api did the interrupt.
      interrupt: async (runId: string, reason: string, more: Omit<s.InterruptRun, "reason"> = {}, options?: RequestOptions): Promise<s.Run> =>
        readRunOrThrow(await request("POST", `/runs/${id(runId)}/interrupt`, { reason, ...more } satisfies s.InterruptRun, options)),
      // The user stops a running, waiting or interrupted run that is not an ops run. The run fails with
      // STOPPED_BY_USER, or STOPPED_BY_OVERSEER for a stop of the overseer (ADR 0040), and gets stoppedAt, its
      // pending wakeups end, and the runner gets a run-stopped wakeup.
      // 409 for another status, an ops run, or while a publish of the draft of the run waits for the runner.
      stop: (runId: string) => call("POST", `/runs/${id(runId)}/stop`, s.Run),
      // The user cancels a queued run that is not an ops run. The run fails with CANCELED_BY_USER, or
      // CANCELED_BY_OVERSEER for a cancel of the overseer (ADR 0040), and gets stoppedAt: no claim takes it. Its pending
      // wakeups end. 409 for another status, for example when a claim came first, and for an ops run.
      cancel: (runId: string) => call("POST", `/runs/${id(runId)}/cancel`, s.Run),
      // The user starts a queued run now, past max_runs: the run gets forcedAt, and the runner gives it a free slot or
      // its one forced slot. A forced run stays forced: a second call gives the run as it is. 409 for a run that is not
      // queued, and for an ops run.
      startNow: (runId: string) => call("POST", `/runs/${id(runId)}/start-now`, s.Run),
      // The runner starts the agent of the run, and then beats while the agent works. 409 RUN_IS_STOPPED on a
      // stopped run.
      heartbeat: (runId: string) => call("POST", `/runs/${id(runId)}/heartbeat`, s.Run),
      // The text the agent writes in the run. It goes into the messages of the watch of the run.
      addMessage: (runId: string, input: s.CreateAgentMessage, options?: RequestOptions) =>
        call("POST", `/runs/${id(runId)}/messages`, s.Message, input, options),
      // A tool call, an end of a turn, or a start or end of a subagent in the run.
      addActivity: (runId: string, input: s.CreateActivity, options?: RequestOptions) =>
        call("POST", `/runs/${id(runId)}/activity`, s.Activity, input, options),
      // The usage of one Agent SDK query of the run, in each status of the run. 201 with the totals of the run. The
      // same key again is a retry: 200, and the totals do not change. 404 when the run does not exist.
      addUsage: (runId: string, input: s.CreateUsage, options?: RequestOptions) =>
        call("POST", `/runs/${id(runId)}/usage`, s.UsageTotals, input, options),
      // Newest first, at most limit rows.
      activity: (runId: string, params: { limit?: number } = {}) =>
        call("GET", `/runs/${id(runId)}/activity${query(params)}`, z.array(s.Activity)),
      // The closed exchanges of the run, by seq. 404 when the run does not exist.
      exchanges: (runId: string) => call("GET", `/runs/${id(runId)}/exchanges`, z.array(s.Exchange)),
      // The runner of a stopped turn sends the commits of the exchange that the stop closed. 200 with the exchange. 409
      // when the run is not stopped, the stop closed no exchange, or the exchange has commits; 409
      // RUN_TURN_OF_OTHER_RUNNER when the turn is of another runner. 404 when the run does not exist.
      exchangeCommits: (runId: string, input: s.PutExchangeCommits) =>
        call("PUT", `/runs/${id(runId)}/exchange-commits`, s.Exchange, input),
      // The labels of the exchanges of the run, by createdAt. 404 when the run does not exist.
      labels: (runId: string) => call("GET", `/runs/${id(runId)}/labels`, z.array(s.ExchangeLabel)),
      // The runner reports the stack of the worktree of the run. The report replaces the last one. 409 when
      // the run has no worktree.
      putStack: (runId: string, report: s.PutRunStack) => call("PUT", `/runs/${id(runId)}/stack`, s.Run, report),
      // Records a Linear document that the run created or updated. A second save of the same document
      // changes its title, url and updatedAt, and keeps its action. 404 when the run does not exist.
      putDocument: (runId: string, documentId: string, input: s.PutRunDocument) =>
        call("PUT", `/runs/${id(runId)}/documents/${id(documentId)}`, s.RunDocument, input),
      // The Linear documents of the run. Newest updatedAt first.
      documents: (runId: string, options?: RequestOptions) =>
        call("GET", `/runs/${id(runId)}/documents`, z.array(s.RunDocument), undefined, options),
      // The draft replies of an answer run, as a draft round of the watch of the run. The round of the watch
      // in draft or failed becomes superseded. 409 for an ops run, and for a run older than the run of a round
      // of the watch.
      saveReplyRound: (runId: string, input: s.CreateReplyRound) =>
        call("POST", `/runs/${id(runId)}/reply-rounds`, s.ReplyRound, input),
    },
    replies: {
      // The user edits a reply. 409 when the reply is posted, or its round is not in draft or failed.
      update: (replyId: string, input: s.UpdateReply) => call("PATCH", `/replies/${id(replyId)}`, s.Reply, input),
    },
    replyRounds: {
      // The user sends a round in draft or failed: it is sending, with a send-replies wakeup. 409 in another
      // status. 400 when each reply that is not posted is dropped.
      send: (roundId: string) => call("POST", `/reply-rounds/${id(roundId)}/send`, s.ReplyRound),
      // The runner ends the send of a round in sending: sent or failed, and the replies that it posted. It acks
      // wakeupId, the send-replies wakeup of the send. 409 when the round is not sending, or when no pending
      // send-replies wakeup of the round has the ID. 400 when posted names a dropped reply or a reply of another
      // round. 400 for a sent round with a reply that is not posted or dropped, and a failed round with no error.
      finish: (roundId: string, input: s.FinishReplyRound) =>
        call("PATCH", `/reply-rounds/${id(roundId)}`, s.ReplyRound, input),
      // The runner tells that it posted a reply of a round in sending. The API sets its postedAt, and keeps the
      // postedAt of a posted reply. 409 when the round is not sending, or when no pending send-replies wakeup of
      // the round has the ID. 400 for a dropped reply or a reply of another round.
      posted: (roundId: string, input: s.PostedReply) =>
        call("POST", `/reply-rounds/${id(roundId)}/posted`, s.Reply, input),
    },
    issues: {
      // Writes the issues that are new or have a newer updatedAt, and returns the rows it wrote. fetchStartedAt:
      // when the sync started to get all the issues from Linear. rescope: the sync reads all the issues of a new scope.
      upsert: (issues: s.UpsertIssue[], opts: { fetchStartedAt?: string; rescope?: boolean } = {}) =>
        call(
          "PUT",
          `/issues${query({ fetchStartedAt: opts.fetchStartedAt, rescope: opts.rescope ? "true" : undefined })}`,
          z.array(s.Issue),
          issues,
        ),
      // Deletes the rows of the team of the issues that Linear deleted or moved out of the scope of the team, and returns
      // the keys of the rows it deleted. A key with no row or with a row of another team is not in the answer. The open
      // watch of each deleted key ends, and of the team for a key with no row.
      remove: (keys: string[], { team }: TeamOption) => call("POST", `/issues/remove${query({ team })}`, z.array(s.IssueKey), keys),
      // See IssueListQuery. An empty keys sends no filter, so the api gives all the rows.
      list: ({ keys = [], ...params }: { status?: string; keys?: string[]; team?: s.Team } = {}) =>
        call("GET", `/issues${query({ ...params, keys: keys.join(",") || undefined })}`, z.array(s.Issue)),
      // Only the key and the title of each synced issue, in the order of list.
      titles: () => call("GET", "/issues/titles", z.array(s.IssueTitle)),
      // One synced issue. The key is an IssueKey: a key that is not valid gives 400. 404 when the store
      // has no row for the key.
      get: (key: string) => call("GET", `/issues/${id(key)}`, s.Issue),
      // Replaces the stored "blocks" relations to the issues of the team with these, and returns all the stored
      // ones.
      setBlockers: (blockings: s.IssueBlocking[], { team }: TeamOption) =>
        call("PUT", `/issues/blockers${query({ team })}`, z.array(s.IssueBlocking), blockings),
      // Only the cursor of the sync of the team, so that the runner does not get every row on each sync.
      cursor: ({ team }: TeamOption) => call("GET", `/issues/cursor${query({ team })}`, s.IssueCursor),
      // Records a sync of the team that ended with no error, the key of the Linear team and the Linear project that it
      // read (null: the whole team). The API stamps the time.
      synced: ({ team, linearTeam = null, project = null }: TeamOption & { linearTeam?: string | null; project?: string | null }) =>
        call("POST", `/issues/sync${query({ team })}`, s.IssueSyncStatus, { linearTeam, project } satisfies s.SyncIssues),
      syncStatus: ({ team }: TeamOption) => call("GET", `/issues/sync${query({ team })}`, s.IssueSyncStatus),
      // Marks the start of the writes of a sync of a new scope of the team. The cursor gives the mark until the next
      // synced. The time of the last sync with no error stays.
      rescoping: ({ team }: TeamOption) => call("POST", `/issues/rescope${query({ team })}`, z.undefined()),
    },
    checkout: {
      // The runner reports the result of each update of its primary checkout. The API keeps only the
      // last report of each team, and stamps the time.
      report: (input: s.ReportCheckout, { team }: TeamOption) =>
        call("PUT", `/checkout${query({ team })}`, s.CheckoutState, input),
      get: ({ team }: TeamOption) => call("GET", `/checkout${query({ team })}`, s.CheckoutState),
    },
    disk: {
      // The runner reports its disks on a change, else once each minute. The API keeps only the last report,
      // of each team, and stamps the time.
      report: (input: s.ReportDisk, { team }: TeamOption) => call("PUT", `/disk${query({ team })}`, s.DiskState, input),
      get: ({ team }: TeamOption) => call("GET", `/disk${query({ team })}`, s.DiskState),
    },
    stacks: {
      // The runner sends a snapshot of all the worktree stacks of the host (ADR 0032). The API keeps only the
      // last snapshot of each team, and stamps the time.
      put: (input: s.PutStacks, { team }: TeamOption) => call("PUT", `/stacks${query({ team })}`, s.Stacks, input),
      get: ({ team }: TeamOption) => call("GET", `/stacks${query({ team })}`, s.Stacks),
    },
    runner: {
      // The runner reports the state of its claim when it starts and when the state changes. The API keeps
      // only the last report of each team, and stamps the time. A report that names its runner throws a 409 while
      // another runner holds a lease that did not expire, and the last report stays.
      report: (input: s.ReportRunner, { team }: TeamOption) =>
        call("PUT", `/runner${query({ team })}`, s.RunnerState, input),
      get: ({ team, ...options }: RequestOptions & TeamOption) =>
        call("GET", `/runner${query({ team })}`, s.RunnerState, undefined, options),
      // The runner of each team that has a runner report, in the order of team. A team token gets the whole state
      // only of its team, and only { team } of the others (isRunnerState).
      list: () => call("GET", "/runners", s.RunnerList),
      // Takes or renews the runner lease of the team. A 409 is no error: the result has held false and the holder.
      lease: async (input: s.TakeLease, { team, ...options }: RequestOptions & TeamOption): Promise<s.LeaseResult> => {
        try {
          return { held: true, lease: await call("PUT", `/runner/lease${query({ team })}`, s.RunnerLease, input, options) };
        } catch (err) {
          const holder = err instanceof ApiRequestError && err.status === 409 ? s.RunnerLease.safeParse(err.raw) : null;
          if (holder?.success) return { held: false, lease: holder.data };
          throw err;
        }
      },
      // Removes the lease of the team when input.runner holds it. Else the lease stays.
      release: async (input: s.ReleaseLease, { team, ...options }: RequestOptions & TeamOption): Promise<void> => {
        await request("DELETE", `/runner/lease${query({ team })}`, input, options);
      },
      // Writes the drain record of the team (WT-818). It replaces the current record. 400 when opsRunId is not null
      // and not the active ops run of the team.
      drain: (input: s.StartDrain, { team }: TeamOption) =>
        call("PUT", `/runner/drain${query({ team })}`, s.RunnerDrain, input),
      // Removes the drain record of the team. With since, only the record with that since goes: the caller gives the
      // since of the record that it wrote. The result is the record that went, with its stopAt (WT-997). Null on a 204:
      // no record went, or an older api that does not send the record.
      endDrain: async ({ team, since }: s.EndDrainQuery): Promise<s.RunnerDrain | null> => {
        const json = await request("DELETE", `/runner/drain${query({ team, since })}`);
        return json === undefined ? null : s.RunnerDrain.parse(json);
      },
      // Stops the drain record of the team with that since: the api sets its stopAt, and the drain of the ops run ends
      // with no restart (WT-997). 404 when no record has that since, 409 when the record has no ops run.
      stopDrain: ({ team, since }: s.StopDrainQuery) => call("POST", `/runner/drain/stop${query({ team, since })}`, s.RunnerDrain),
    },
    ops: {
      // A new watch without an issue and its queued ops run. A 409 is no error: the result has started false and
      // the ops run that is queued, running, waiting or interrupted.
      start: async (input: s.StartOps): Promise<s.OpsStartResult> => {
        try {
          return { started: true, run: await call("POST", "/ops", s.Run, input) };
        } catch (err) {
          const busy = err instanceof ApiRequestError && err.status === 409 ? s.Run.safeParse(err.raw) : null;
          if (busy?.success) return { started: false, run: busy.data };
          throw err;
        }
      },
      // The last report of the supervisor of the team, and the newest ops run of the team for each action.
      get: ({ team }: TeamOption) => call("GET", `/ops${query({ team })}`, s.OpsState),
    },
    releases: {
      // The releases, newest first, each with the summary of its run (ADR 0023).
      list: () => call("GET", "/releases", z.array(s.ReleaseListItem)),
      // The done releases with no publishedAt, oldest first: the work of the publish check (ADR 0026).
      unpublished: () => call("GET", `/releases${query({ unpublished: "1" })}`, z.array(s.Release)),
      get: (releaseId: string) => call("GET", `/releases/${id(releaseId)}`, s.Release),
      // The supervisor reports the end of the release of the run. 404 when the run is not a release ops run. 409
      // when the run or the release already ended, unless the body is the same as the stored release.
      finish: (runId: string, input: s.PutRelease, options?: RequestOptions) =>
        call("PUT", `/runs/${id(runId)}/release`, s.Release, input, options),
      // The publish check of the runner reports each step of the publish. A retry with the body of the stored
      // publish gets the stored release. 409 when the release is not done; when it is already published and the body
      // is not the same as the stored publish; and when the tag or the GitHub URL is not release-<number>.
      publish: (releaseId: string, input: s.PutPublish, options?: RequestOptions) =>
        call("PUT", `/releases/${id(releaseId)}/publish`, s.Release, input, options),
    },
    // The reads of the bundles (ADR 0034). The writes are in createBundleWriter.
    bundles: {
      list: () => call("GET", "/bundles", z.array(s.Bundle)),
      // Newest first.
      versions: (name: string) => call("GET", `/bundles/${id(name)}/versions`, z.array(s.BundleVersionSummary)),
      version: (name: string, number: number) => call("GET", `/bundles/${id(name)}/versions/${number}`, s.BundleVersion),
    },
    teams: {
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
    },
    supervisor: {
      // The API keeps only the last report of the supervisor of each team, and stamps the time.
      report: (input: s.PutSupervisor, { team }: TeamOption) =>
        call("PUT", `/supervisor${query({ team })}`, s.SupervisorReport, input),
    },
    usage: {
      // The watches with a merged PR, each with the usage of all its runs. Newest merge first. team: only the watches
      // of the team.
      prs: (params: { team?: s.Team } = {}) => call("GET", `/usage/prs${query(params)}`, z.array(s.UsagePr)),
    },
    metrics: {
      // The watches of the team with a merged PR in the range, newest merge first, each with all its runs other than
      // chat and other than a canceled run. from defaults to to - 30 days, to to now. 400 when from is after to.
      prs: (params: s.MetricsQuery) => call("GET", `/metrics/prs${query(params)}`, z.array(s.MetricsPr)),
      // The hints and the handoff shapes of Jev of the team in the range against the final decision, by Jev model and
      // week. The same range and the same 400 as prs.
      jev: (params: s.MetricsQuery) => call("GET", `/metrics/jev${query(params)}`, s.JevAgreement),
    },
    inProgress: {
      // The watches that are not done, newest first, with the facts that the list shows.
      list: (params: s.InProgressQuery = {}) => call("GET", `/in-progress${query(params)}`, z.array(s.InProgressWatch)),
    },
    done: {
      // The done watches and the closed issues without a watch, newest first. At most limit rows.
      list: (params: { limit?: number; team?: s.Team } = {}) => call("GET", `/done${query(params)}`, z.array(s.DoneRow)),
    },
    sightings: {
      // Newest first.
      list: (params: { status?: s.SightingStatus; team?: s.Team } = {}) =>
        call("GET", `/sightings${query(params)}`, z.array(s.Sighting)),
      // Dismisses the sighting, or starts a watch on its issue.
      decide: (sightingId: string, input: s.DecideSighting) =>
        call("POST", `/sightings/${id(sightingId)}/decision`, s.Sighting, input),
      // The open sightings with no hint for the updatedAt of their issue.
      pendingHints: ({ team }: { team?: s.Team } = {}) => call("GET", `/sightings/hints/pending${query({ team })}`, z.array(s.PendingHint)),
      addHint: (sightingId: string, input: s.CreateSightingHint) =>
        call("POST", `/sightings/${id(sightingId)}/hints`, s.SightingHint, input),
    },
    drafts: {
      // Opens the draft of a scoping run on an issue.
      open: (root: string, input: s.OpenDraft) => call("POST", `/drafts/${id(root)}`, s.ScopingDraft, input),
      get: (root: string) => call("GET", `/drafts/${id(root)}`, s.ScopingDraft),
      save: (root: string, input: s.SaveDraftDocRequest) =>
        call("PUT", `/drafts/${id(root)}/docs/${id(input.ref)}`, s.ScopingDraft, input),
      // Drops a proposed child.
      drop: (root: string, ref: string, input: s.DraftRun) =>
        call("DELETE", `/drafts/${id(root)}/docs/${id(ref)}`, s.ScopingDraft, input),
      // The user publishes the draft to Linear: makes a scoping-complete wakeup, answers 202. 409 when the
      // draft has no spec of the root, a doc has problems, a question of the issue is open, the draft is
      // complete or a publish waits.
      complete: (root: string) => call("POST", `/drafts/${id(root)}/complete`, s.ScopingDraft),
      // The runner stores the result of a publish step on the doc.
      markDoc: (root: string, ref: string, input: s.MarkDraftDoc) =>
        call("POST", `/drafts/${id(root)}/docs/${id(ref)}/publish`, s.ScopingDraft, input),
      // The runner stores why the publish stopped, and acks the wakeup.
      failPublish: (root: string, input: s.FailPublish) =>
        call("POST", `/drafts/${id(root)}/publish/fail`, s.ScopingDraft, input),
      // The agent read the changes that stopped the publish: clears the failure.
      readChanges: (root: string, input: s.DraftRun) =>
        call("POST", `/drafts/${id(root)}/publish/read`, s.ScopingDraft, input),
      // The runner sets completedAt, and acks the wakeup.
      published: (root: string, input: s.FinishPublish) =>
        call("POST", `/drafts/${id(root)}/publish/done`, s.ScopingDraft, input),
    },
    // The list of the team tokens. Only the global token lists them: a team token gets 403. The make and the revoke
    // are in createTokenWriter.
    teamTokens: {
      // Newest first, with no token.
      list: () => call("GET", "/team-tokens", z.array(s.TeamToken)),
    },
    token: {
      // The team of the token of the client. Null for the global token.
      self: (options?: RequestOptions) => call("GET", "/token", s.TokenSelf, undefined, options),
    },
    wakeups: {
      // Also the wakeups that are not due yet, each with its dueAt. Without kind: no wakeup of an ops run (the
      // runner). kind ops: only the wakeups of ops runs (the supervisor). Read one wakeup at a time: a wakeup that
      // does not parse, such as a reason of a newer api, is not in the list, and the other wakeups are.
      pending: async (params: Omit<s.ClaimQuery, "forced" | "chat" | "skipDev">): Promise<s.Wakeup[]> => {
        const rows = z.array(z.unknown()).parse(await request("GET", `/wakeups${query(params)}`));
        return rows.flatMap((row) => {
          const w = s.Wakeup.safeParse(row);
          return w.success ? [w.data] : [];
        });
      },
      // 409 for a send-replies wakeup: replyRounds.finish acks it.
      ack: (wakeupId: string, input?: s.AckWakeup, options?: RequestOptions) =>
        call("POST", `/wakeups/${id(wakeupId)}/ack`, s.Wakeup, input, options),
    },
  };
}
