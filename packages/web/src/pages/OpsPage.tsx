import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import { Rocket } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import {
  type OpsAction,
  type OpsState,
  type Release,
  type ReleaseListItem,
  type Run,
  type RunnerDrain,
  type Stacks,
  SUPERVISOR_STALE_MS,
} from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { CopyButton } from "../components/CopyButton.tsx";
import { IssueLink } from "../components/IssueLink.tsx";
import { WatchIconLink } from "../components/IconLinks.tsx";
import { TeamRunnerRow } from "../components/RunnerRow.tsx";
import { RunnerWarning } from "../components/RunnerWarning.tsx";
import { MAIN_TEAM, pickerTeams, useRunners, useTeams } from "../runners.tsx";
import { topicsOf } from "../topics.ts";
import { Time } from "../components/Time.tsx";
import { useLive, useNow } from "../useLive.ts";
import { HealthPanel } from "./HealthPanel.tsx";
import { STACK_REPORT_LIMIT_MS } from "./RunCard.tsx";
import { ownerPath, runPath, teamOf as issueTeam, watchPath } from "../owner.ts";
import { formatDuration } from "../time.ts";
import { teamPath, useTeam } from "../team.tsx";


// The label of the button of each action.
export const OPS_ACTIONS: Record<OpsAction, string> = {
  runner: "Restart the runner",
  pull: "Pull main",
  up: "Docker up",
  release: "Release",
};

// The rows of the Commands tab. The row of release is in the Releases tab.
const COMMANDS: OpsAction[] = ["runner", "pull", "up"];

// The list shows this number of the newest releases, and Load more shows this number more.
export const RELEASES_PAGE = 10;

// The rows of the Commands tab of a team other than WT: its supervisor has only the runner action (ADR 0033).
const TEAM_COMMANDS: OpsAction[] = ["runner"];

type Tab = "releases" | "commands" | "stacks" | "health" | "runners";
const TABS: { key: Tab; label: string }[] = [
  { key: "releases", label: "Releases" },
  { key: "commands", label: "Commands" },
  { key: "stacks", label: "Stacks" },
  { key: "health", label: "Health" },
  { key: "runners", label: "Runners" },
];
// The releases exist only for WT (ADR 0033), so another team has no Releases tab.
const tabsOf = (team: string) => (team === MAIN_TEAM ? TABS : TABS.filter((t) => t.key !== "releases"));
// The tab is in the URL (?tab=commands), so that a link can open it. With no tab, or a tab that the team does not
// have, the page opens the first tab of the team: Releases for WT, Commands for another team.
const tabOf = (params: URLSearchParams, tabs: typeof TABS): Tab =>
  tabs.find((t) => t.key === params.get("tab"))?.key ?? tabs[0]!.key;

// The statuses of an op that is not over. While one op has one, no other op starts.
const ACTIVE: Run["status"][] = ["queued", "running", "waiting", "interrupted"];

const withRun = (state: OpsState, run: Run): OpsState =>
  run.opsAction ? { ...state, last: { ...state.last, [run.opsAction]: run } } : state;

// The follow-up of the last op of the action, until an op of the follow-up starts after that op.
const pendingFollowUp = (state: OpsState, run: Run | null): OpsAction | null => {
  const followUp = run?.opsFollowUp ?? null;
  if (!run || !followUp) return null;
  const later = state.last[followUp];
  return later && Date.parse(later.createdAt) > Date.parse(run.createdAt) ? null : followUp;
};

// The team is in the URL (?team=NS), so that a link can open it. With no team, or a team that is not in the list of
// the teams, the page opens WT.
const teamOf = (params: URLSearchParams, teams: string[]): string => {
  const team = params.get("team");
  return team && teams.includes(team) ? team : MAIN_TEAM;
};

// The ops of one team (ADR 0033), with a picker of the team when the api has two teams or more. The runner row of the
// picked team is in the Runners tab.
export function OpsPage() {
  const id = useId();
  const [params, setParams] = useSearchParams();
  const { live } = useRunners();
  const teams = useTeams();
  const team = teamOf(params, teams);
  // A team in the URL can be in the list that is not loaded yet. The page waits for the list, so that it does not
  // load the ops of WT first. After a failed first load, the page does not know the team, so it shows no ops: the
  // buttons of WT must not show for a team in the URL. Only a list that loaded and does not have the team opens WT.
  const named = params.get("team") || MAIN_TEAM;
  const unknown = named !== MAIN_TEAM && !live.data;
  const pick = (next: string) =>
    setParams(
      (was) => {
        const to = new URLSearchParams(was);
        if (next === MAIN_TEAM) to.delete("team");
        else to.set("team", next);
        return to;
      },
      { replace: true },
    );
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title" tabIndex={-1}>
        Ops
      </h1>
      {teams.length > 1 && (
        <div className="field ops-team">
          <label htmlFor={`${id}-team`}>Team</label>
          <select id={`${id}-team`} value={team} onChange={(e) => pick(e.target.value)}>
            {pickerTeams(teams).map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
      )}
      {unknown && live.error ? (
        <p className="state state-error" role="alert">
          Could not load the teams. The ops of {named} do not show.
        </p>
      ) : unknown ? (
        <p className="state" role="status">
          Loading…
        </p>
      ) : (
        // A new body for each team, so that the loads, the error of a start and the announcement are of that team.
        <OpsTeam key={team} team={team} />
      )}
    </section>
  );
}

// The fixed ops actions of the team (ADR 0017, ADR 0023, ADR 0033), and for WT the list of the releases, in tabs.
// Releases (WT only): the Release button and the releases. Commands: the rows of the other actions, only Restart the
// runner for a team other than WT. Stacks, Health and Runners only read. Each button starts an ops run of the team, which the
// supervisor of the team runs.
// The buttons are disabled when that supervisor has no current report, and while an op of the team is active.
function OpsTeam({ team }: { team: string }) {
  const id = useId();
  const client = useClient();
  const [params, setParams] = useSearchParams();
  const tabs = tabsOf(team);
  const tab = tabOf(params, tabs);
  const commands = team === MAIN_TEAM ? COMMANDS : TEAM_COMMANDS;
  const selectTab = (next: Tab) => {
    setParams(
      (was) => {
        const to = new URLSearchParams(was);
        if (next === tabs[0]!.key) to.delete("tab");
        else to.set("tab", next);
        return to;
      },
      { replace: true },
    );
    document.getElementById(`${id}-${next}-tab`)?.focus();
  };
  // Left and right arrows move between the tabs, and wrap at the ends.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const at = tabs.findIndex((t) => t.key === tab);
    const step = event.key === "ArrowRight" ? 1 : -1;
    selectTab(tabs[(at + step + tabs.length) % tabs.length]!.key);
  };
  const runnersParams = new URLSearchParams(params);
  runnersParams.set("tab", "runners");
  const runnersLink = `?${runnersParams.toString()}`;
  const state = useLive(() => client.ops.get({ team }), topicsOf("ops"));
  const releases = useLive(
    () => (team === MAIN_TEAM ? client.releases.list() : Promise.resolve([])),
    topicsOf("releases"),
  );
  const stacks = useLive(() => client.stacks.get({ team }), topicsOf("stacks"));
  const health = useLive(() => client.teamHealth(team), topicsOf("health"));
  const now = useNow();
  const [sending, setSending] = useState(false);
  // The error of the last start that failed, with its action and the createdAt of the op that the row of the action
  // showed at the press (server time), or null when the row showed no op.
  const [failure, setFailure] = useState<{ action: OpsAction; base: string | null; message: string } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  // The number of releases that the list shows. It is here, not in Releases, so that it stays when the tab changes.
  const [shown, setShown] = useState(RELEASES_PAGE);
  const { data } = state;
  // The drain of the runner of the team. The api gives null after until, and the clock of the page hides the
  // line at until also when no load ends.
  const drain = useRunners().live.data?.find((r) => r.team === team)?.drain ?? null;
  const drainLine = drain !== null && Date.parse(drain.until) > now && (
    // A new line for each drain, so that the error of a press is of that drain.
    <DrainLine key={drain.since} team={team} drain={drain} ops={data} announce={setAnnouncement} />
  );

  // The button is the button that the user pressed.
  const start = async (action: OpsAction, button: HTMLButtonElement) => {
    const base = data?.last[action]?.createdAt ?? null;
    setSending(true);
    setFailure(null);
    // A screen reader reads the status only when its text changes. The same text again must first go away.
    setAnnouncement("");
    try {
      // Only the action and the team: the page sends no text to the supervisor.
      const result = await client.ops.start({ action, team });
      state.update((s) => withRun(s, result.run));
      const label = result.run.opsAction ? OPS_ACTIONS[result.run.opsAction] : "An op";
      setAnnouncement(result.started ? `${label} started.` : `${label} is active. Wait until it ends.`);
    } catch (err) {
      // The button must be enabled before it can get the focus.
      flushSync(() => {
        setFailure({ action, base, message: err instanceof Error ? err.message : String(err) });
        setSending(false);
      });
      // A browser moves the focus from the disabled button to the body. Then the button gets the focus again.
      if (document.activeElement === null || document.activeElement === document.body) button.focus();
    } finally {
      setSending(false);
    }
  };

  const report = data?.supervisor;
  const supervisorUp = report != null && now - Date.parse(report.reportedAt) <= SUPERVISOR_STALE_MS;
  const active = data ? Object.values(data.last).some((run) => run !== null && ACTIVE.includes(run.status)) : false;
  const disabled = !supervisorUp || active || sending;
  // A start can fail after the api made the op, for example when the response does not arrive. The error goes when a
  // load shows an op of that action that the api made after the op that the row showed at the press. The check
  // compares two server times: the browser clock can run behind or ahead of the server clock.
  const later = failure && data?.last[failure.action];
  const newer = later && (failure.base === null || Date.parse(later.createdAt) > Date.parse(failure.base));
  const error = failure && !newer ? failure.message : null;

  return (
    <>
      <p className="visually-hidden" role="status">
        {announcement}
      </p>
      {state.loading && (
        <p className="state" role="status">
          Loading…
        </p>
      )}
      {state.error && (
        <p className="state state-error" role="alert">
          {data ? "Could not refresh. Showing the last data." : `Could not load: ${state.error.message}`}
        </p>
      )}
      {data && !supervisorUp && (
        <p className="checkout-state checkout-warn ops-supervisor">
          {/* A report can be old because the api does not answer. Then the page does not blame the supervisor. */}
          <span role="status">
            {state.error ? (
              "The buttons stay off until the supervisor report refreshes."
            ) : team === MAIN_TEAM ? (
              <>
                Supervisor not running: run <code>make supervisor</code>.
              </>
            ) : (
              // The supervisor of another team starts with its devcontainer (ADR 0033).
              `Supervisor of ${team} not running: start its devcontainer again.`
            )}
          </span>
          {report && (
            <>
              {" "}
              Last report{" "}
              <Time at={report.reportedAt} />
              .
            </>
          )}
        </p>
      )}
      {/* The Runners tab has the row with the states of the runner, so the line does not show there. */}
      {tab !== "runners" && <RunnerWarning team={team} to={runnersLink} onSee={() => selectTab("runners")} />}
      {error && (
        <p className="state state-error" role="alert">
          Could not start the op: {error}
        </p>
      )}
      {/* The supervisor line and the error of a start are above the tabs: they apply to the buttons of the Releases
          and Commands tabs. The Stacks, Health and Runners tabs have no button. */}
      <div className="tabs" role="tablist" aria-label="Ops" onKeyDown={onKeyDown}>
        {tabs.map((t) => (
          <button
            key={t.key}
            id={`${id}-${t.key}-tab`}
            type="button"
            role="tab"
            className="tab"
            aria-selected={tab === t.key}
            aria-controls={`${id}-${t.key}`}
            tabIndex={tab === t.key ? 0 : -1}
            onClick={() => tab !== t.key && selectTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tabs.map((t) => (
        <div
          key={t.key}
          id={`${id}-${t.key}`}
          role="tabpanel"
          aria-labelledby={`${id}-${t.key}-tab`}
          hidden={tab !== t.key}
          // The panel gets the focus when the drain line goes with the focus in it.
          tabIndex={-1}
        >
          {tab === t.key && t.key === "releases" && (
            <>
              {drainLine}
              {data && (
                <ReleaseStart
                  followUp={pendingFollowUp(data, data.last.release ?? null)}
                  disabled={disabled}
                  onStart={start}
                />
              )}
              <Releases
                releases={releases.data}
                op={data?.last.release ?? null}
                loading={releases.loading}
                error={releases.error}
                shown={shown}
                onMore={() => setShown((n) => n + RELEASES_PAGE)}
              />
            </>
          )}
          {tab === t.key && t.key === "commands" && drainLine}
          {tab === t.key && t.key === "commands" && data && (
            <ol className="stack" aria-label="Ops actions">
              {commands.map((action) => (
                <li key={action}>
                  <OpsCard
                    action={action}
                    run={data.last[action] ?? null}
                    followUp={pendingFollowUp(data, data.last[action] ?? null)}
                    disabled={disabled}
                    onStart={start}
                  />
                </li>
              ))}
            </ol>
          )}
          {tab === t.key && t.key === "stacks" && (
            <StacksPanel snapshot={stacks.data} loading={stacks.loading} error={stacks.error} />
          )}
          {tab === t.key && t.key === "health" && (
            <HealthPanel health={health.data} loading={health.loading} error={health.error} />
          )}
          {tab === t.key && t.key === "runners" && <TeamRunnerRow team={team} />}
        </div>
      ))}
    </>
  );
}

// The drain before a restart of the runner (WT-818): the ops run that drains, the running runs of the team, and the
// time left. Force removes the drain record, and the restart runs at once. Stop, only for the drain of an op, sets
// stopAt of the record: the drain of the op ends, and the op ends failed with no restart (WT-997). After Stop, the
// line says so, with no time left and no restart that waits, and keeps Force: when the op does not remove the record,
// Force removes it, and the runner does not wait until until. The ops runs of the team are not in the list: the drain does not wait for them.
function DrainLine({
  team,
  drain,
  ops,
  announce,
}: {
  team: string;
  drain: RunnerDrain;
  ops: OpsState | undefined;
  announce: (text: string) => void;
}) {
  const id = useId();
  const section = useRef<HTMLElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  // True while the request of Force or Stop has no response.
  const pending = useRef(false);
  // The line goes after Force, or at a load or at until. When the focus is in the line, the tab panel of the
  // line gets the focus. The line is still in the page when this cleanup runs. A browser moves the focus from the
  // disabled button to the body. When the line goes before the response, the tab panel gets that focus too.
  useLayoutEffect(() => {
    mounted.current = true;
    const el = section.current;
    return () => {
      mounted.current = false;
      const lost = document.activeElement === null || document.activeElement === document.body;
      if (el?.contains(document.activeElement) || (pending.current && lost)) el?.closest<HTMLElement>("[role=tabpanel]")?.focus();
    };
  }, []);
  // A stop, also from another tab, is said once: the line of a record that is already stopped says nothing.
  const stopSaid = useRef(drain.stopAt !== null);
  useEffect(() => {
    if (drain.stopAt === null || stopSaid.current) return;
    stopSaid.current = true;
    announce("The drain stopped. The op ends with no restart.");
  }, [drain.stopAt, announce]);
  const client = useClient();
  const { live } = useRunners();
  const now = useNow();
  const runs = useLive(() => client.runs.list({ status: "running", team }), topicsOf("runs"));
  // True while a press of Force or Stop has no response: both buttons are disabled.
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = runs.data?.filter((run) => run.kind !== "ops") ?? [];
  // The action of the ops run that drains, when it is the last op of its action.
  const action = (Object.keys(OPS_ACTIONS) as OpsAction[]).find((a) => ops?.last[a]?.id === drain.opsRunId);

  const force = async () => {
    setBusy(true);
    setError(null);
    // A screen reader reads the status only when its text changes. The same text again must first go away.
    announce("");
    pending.current = true;
    try {
      await client.runners.endDrain({ team, since: drain.since });
      pending.current = false;
      if (mounted.current) {
        // A browser moves the focus from the disabled button to the body. Then the tab panel gets the focus.
        if (document.activeElement === document.body) section.current?.closest<HTMLElement>("[role=tabpanel]")?.focus();
        // After a stop, the op restarts only when it still waits for the record.
        announce(drain.stopAt ? "The drain record is removed." : "The drain ended. The restart runs now.");
      }
      // The change event of runner_report loads the runners again. The line goes now, not at that load. A load can
      // show a new drain before the response arrives: that drain stays.
      live.update((list) => list.map((r) => (r.team === team && r.drain?.since === drain.since ? { ...r, drain: null } : r)));
    } catch (err) {
      pending.current = false;
      // The button must be enabled before it can get the focus.
      flushSync(() => {
        setError(`Could not end the drain: ${err instanceof Error ? err.message : String(err)}`);
        setBusy(false);
      });
      // A browser moves the focus from the disabled button to the body. Then the button gets the focus again.
      if (document.activeElement === null || document.activeElement === document.body) button.current?.focus();
    }
  };

  const stop = async () => {
    setBusy(true);
    setError(null);
    announce("");
    pending.current = true;
    try {
      const stopped = await client.runners.stopDrain({ team, since: drain.since });
      pending.current = false;
      // The line shows the stop now, not at the load of the change event. Stop goes then, so the focus goes to the tab
      // panel. The line says the stop when its stopAt changes.
      flushSync(() => {
        setBusy(false);
        live.update((list) => list.map((r) => (r.team === team && r.drain?.since === drain.since ? { ...r, drain: stopped } : r)));
      });
      if (mounted.current && (document.activeElement === null || document.activeElement === document.body)) {
        section.current?.closest<HTMLElement>("[role=tabpanel]")?.focus();
      }
    } catch (err) {
      pending.current = false;
      flushSync(() => {
        setError(`Could not stop the drain: ${err instanceof Error ? err.message : String(err)}`);
        setBusy(false);
      });
      if (document.activeElement === null || document.activeElement === document.body) stopButton.current?.focus();
    }
  };

  return (
    <section ref={section} className="checkout-state checkout-warn ops-drain" aria-labelledby={`${id}-title`}>
      <p className="card-meta">
        <span id={`${id}-title`}>Drain before a restart of the runner</span>
        <span>
          {drain.opsRunId === null ? (
            "From make runner or make up in a console"
          ) : (
            <>
              From the op{" "}
              <Link to={runPath(drain.opsRunId)}>{action ? OPS_ACTIONS[action] : "Open the op"}</Link>
            </>
          )}
        </span>
        {/* A stopped drain has no restart to wait for: the line shows no time left. */}
        {!drain.stopAt && <span>{formatDuration(new Date(now).toISOString(), drain.until)} left</span>}
      </p>
      {runs.loading && <p role="status">Loading the running runs…</p>}
      {runs.error && (
        <p className="run-error" role="alert">
          {runs.data ? "Could not refresh the running runs. Showing the last data." : `Could not load the running runs: ${runs.error.message}`}
        </p>
      )}
      {runs.data && running.length === 0 && <p>{drain.stopAt ? "No run is running." : "No run is running. The restart runs soon."}</p>}
      {running.length > 0 && (
        <>
          <p id={`${id}-runs`}>{drain.stopAt ? "Runs in the drain:" : "The restart waits for these runs:"}</p>
          <ul className="release-prs" aria-labelledby={`${id}-runs`}>
            {running.map((run) => (
              <li key={run.id}>
                <Link to={runPath(run.id, issueTeam(run.issue))}>{run.issue ?? "No issue"}</Link> {run.kind ?? "run"}
              </li>
            ))}
          </ul>
        </>
      )}
      {error && (
        <p className="run-error" role="alert">
          {error}
        </p>
      )}
      {drain.stopAt && <p>{STOPPED}</p>}
      <div className="actions">
        <button ref={button} type="button" className="primary" disabled={busy} onClick={() => void force()}>
          Force
        </button>
        {/* A drain of make runner or make up in a console reads no stop (409). A stopped drain has no second stop. */}
        {drain.opsRunId !== null && !drain.stopAt && <StopButton ref={stopButton} disabled={busy} onClick={() => void stop()} />}
      </div>
    </section>
  );
}

// The line of a stopped drain. While the op still waits for the record, Force removes it and the op restarts.
const STOPPED = "Stopped. The op ends with no restart. Force removes the record, and an op that still waits restarts at once.";

// The Stop button of the drain line. When it goes with the focus on it, for example after a stop from another tab, the
// tab panel of the line gets the focus. The button is still in the page when this cleanup runs.
function StopButton({ ref, disabled, onClick }: { ref: RefObject<HTMLButtonElement | null>; disabled: boolean; onClick: () => void }) {
  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (el && document.activeElement === el) el.closest<HTMLElement>("[role=tabpanel]")?.focus();
    };
  }, [ref]);
  return (
    <button ref={ref} type="button" disabled={disabled} onClick={onClick}>
      Stop
    </button>
  );
}

type StackRow = Stacks["stacks"][number];
type StackService = NonNullable<StackRow["services"]>[number];

// True when the snapshot is too old to show the state of its stacks: the state is unknown (ADR 0010, and ADR 0032).
export const stacksAreOld = (reportedAt: string, now: number) => now - Date.parse(reportedAt) > STACK_REPORT_LIMIT_MS;

const running = (service: StackService) => service.state === "running";
const serviceStandsOut = (service: StackService) =>
  !running(service) || (service.health !== null && service.health !== "healthy");
// A stack is down when no service runs, or when the runner could not read it.
const stackIsDown = (stack: StackRow) => stack.services === null || !stack.services.some(running);
// A stack of a done watch with a running service: the sweep of ADR 0022 did not stop it.
export const doneStillUp = (stack: StackRow) =>
  stack.run?.watchDone === true && (stack.services ?? []).some(running);

// The name of the worktree: the name after the last /.worktrees/ of the path. The path is the directory of the first
// compose file of the stack, which can be a subdirectory of the worktree. A path with no /.worktrees/ gives its last
// name.
const worktreeName = (path: string) => {
  const trimmed = path.replace(/\/+$/, "");
  const marker = "/.worktrees/";
  const at = trimmed.lastIndexOf(marker);
  const name = at === -1 ? trimmed.split("/").pop() : trimmed.slice(at + marker.length).split("/")[0];
  return name || path;
};

// The last snapshot of the worktree stacks of the host (ADR 0032), in the order of the api: by
// project. The tab only reads: the user stops a stack in a terminal. It is not a live region: a screen reader does not
// announce a change of a stack that the user did not cause.
function StacksPanel({ snapshot, loading, error }: { snapshot?: Stacks; loading: boolean; error?: Error }) {
  const id = useId();
  const now = useNow();
  const old = snapshot?.reportedAt != null && stacksAreOld(snapshot.reportedAt, now);
  return (
    <section className="ops-stacks" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="section-title">
        Stacks
      </h2>
      {loading && (
        <p className="state" role="status">
          Loading…
        </p>
      )}
      {error && (
        <p className="state state-error" role="alert">
          {snapshot ? "Could not refresh the stacks. Showing the last data." : `Could not load the stacks: ${error.message}`}
        </p>
      )}
      {snapshot && snapshot.reportedAt === null && <p className="state">No stack report yet.</p>}
      {snapshot?.reportedAt && (
        <>
          <p className="last-sync">
            Last report <Time at={snapshot.reportedAt} />
          </p>
          {old && (
            <p className="checkout-state checkout-warn stacks-old">
              The report is old: the state of each stack is unknown.
            </p>
          )}
          {snapshot.error !== null && (
            // The time of the report is on the Last report line above.
            <p className="run-error">Could not list the stacks: {snapshot.error}</p>
          )}
          {!old && snapshot.error === null && snapshot.stacks.length === 0 && (
            <p className="state">No worktree stack is up.</p>
          )}
          {snapshot.stacks.length > 0 && (
            <ul className="stack" aria-label="Worktree stacks">
              {snapshot.stacks.map((stack) => (
                <li key={stack.project}>
                  <StackCard stack={stack} old={old} />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

// One worktree stack: its worktree, project, run and services. When the snapshot is old, the card shows the state as
// unknown: no service state, and no mark of a stack that is down or still up.
function StackCard({ stack, old }: { stack: StackRow; old: boolean }) {
  const id = useId();
  const down = !old && stackIsDown(stack);
  const stillUp = !old && doneStillUp(stack);
  const { run } = stack;
  return (
    <article
      className={`row stack-card${down ? " stack-down" : ""}${stillUp ? " stack-still-up" : ""}`}
      aria-labelledby={`${id}-title`}
    >
      <p className="card-meta">
        <span id={`${id}-title`} className="card-title" title={stack.worktree}>
          {worktreeName(stack.worktree)}
        </span>
        <code>{stack.project}</code>
        {run ? (
          <>
            <Link to={watchPath(run.watchId, issueTeam(run.issue))}>{run.issue ?? "No issue"}</Link>
            <span>{run.kind ?? "from status"}</span>
            <span className={`badge badge-${run.status}`}>{run.status}</span>
            {stillUp ? (
              <span className="badge badge-stack-still-up">Done watch, still up</span>
            ) : (
              <span>{run.watchDone ? "Done watch" : "Open watch"}</span>
            )}
          </>
        ) : (
          <span>No run</span>
        )}
        {down && <span className="badge badge-stack-down">Down</span>}
      </p>
      {old ? (
        <p className="state">State unknown.</p>
      ) : stack.services === null ? (
        <p className="run-error">Could not read the stack: {stack.error ?? "no error given"}</p>
      ) : stack.services.length === 0 ? (
        <p className="state">No service.</p>
      ) : (
        <ul className="stack-services" aria-label="Services">
          {/* compose ps gives one row for each container, so a name can repeat: a replica or a one-off compose run. */}
          {stack.services.map((service, i) => {
            const out = serviceStandsOut(service);
            return (
              <li key={`${service.name}-${i}`} className={out ? "stack-service-out" : undefined}>
                <span className="stack-service-name">{service.name}</span> <span>{service.state}</span>
                {service.health !== null && <span>, {service.health}</span>}
                {/* The class shows the mark. A screen reader reads this text. */}
                {out && <span className="visually-hidden">, needs attention</span>}
              </li>
            );
          })}
        </ul>
      )}
    </article>
  );
}

// The releases, newest first (ADR 0023), with the SHA, the PRs and the run summary of each. The api gives all the
// releases.
function Releases({
  releases,
  op,
  loading,
  error,
  shown,
  onMore,
}: {
  releases?: ReleaseListItem[];
  // The last release op, or null. The running release of that op shows the state of the op; another running release
  // shows "Running".
  op: Run | null;
  loading: boolean;
  error?: Error;
  shown: number;
  onMore: () => void;
}) {
  const list = useRef<HTMLOListElement>(null);
  // The index of the first release that Load more shows. The last Load more removes its button, so the focus goes to
  // that release and not to the body.
  const focusAt = useRef<number | null>(null);
  useEffect(() => {
    const at = focusAt.current;
    focusAt.current = null;
    if (at !== null) (list.current?.children[at] as HTMLElement | undefined)?.focus();
  }, [shown]);
  return (
    // No heading: the tab names the panel, and the list has its own name.
    <section className="ops-releases">
      {loading && (
        <p className="state" role="status">
          Loading…
        </p>
      )}
      {error && (
        <p className="state state-error" role="alert">
          {releases ? "Could not refresh the releases. Showing the last data." : `Could not load the releases: ${error.message}`}
        </p>
      )}
      {releases && releases.length === 0 && <p className="state">No release yet.</p>}
      {releases && releases.length > 0 && (
        <ol ref={list} className="stack" aria-label="Releases">
          {releases.slice(0, shown).map((release) => (
            <li key={release.id} tabIndex={-1}>
              {compact(release) ? <ReleaseLine release={release} /> : <ReleaseRow release={release} op={op} />}
            </li>
          ))}
        </ol>
      )}
      {releases && releases.length > shown && (
        <p className="ops-more">
          <button
            type="button"
            className="secondary"
            onClick={() => {
              focusAt.current = shown;
              onMore();
            }}
          >
            Load more
          </button>
        </p>
      )}
    </section>
  );
}

// A release with no data is one line: a done release with a PR list and no PRs or commits, and a failed release with
// no PRs or commits. A release with PRs or commits keeps its full row, so that they show. A release with an error of
// the PR list or of the publish keeps its full row, so that the error shows. A done release with no SHA or no
// previous SHA keeps its full row, which says why it has no PR list.
const compact = (release: Release) =>
  release.prsError === null &&
  release.publishError === null &&
  release.prs.length === 0 &&
  release.commits.length === 0 &&
  (release.status === "failed" ||
    (release.status === "done" && release.sha !== null && release.prevSha !== null));

// A release line is named without its links and its copy button, so that a screen reader does not read "Open the
// watch", "Copy SHA" or "Copied" in the name of each line.
function ReleaseLine({ release }: { release: ReleaseListItem }) {
  const id = useId();
  return (
    <article className="row" aria-labelledby={`${id}-status ${id}-sha ${id}-date`}>
      <p className="card-meta">
        <span id={`${id}-status`} className={`badge badge-${release.status}`}>
          {release.status}
        </span>
        {release.sha ? (
          <span className="copy-value">
            <code id={`${id}-sha`} title={release.sha}>
              {release.sha.slice(0, 7)}
            </code>
            <CopyButton text={release.sha} label="Copy SHA" size={14} />
          </span>
        ) : (
          <span id={`${id}-sha`}>No SHA</span>
        )}
        {release.status === "done" && <PublishMeta release={release} date={false} />}
        <Time id={`${id}-date`} at={release.startedAt} />
        {release.status === "done" ? (
          <span>No PRs</span>
        ) : (
          <span className="run-error">
            {release.failedStep ? `Failed step: ${release.failedStep}` : "No step recorded"}
          </span>
        )}
        <WatchIconLink to={runPath(release.runId)} label="Open the watch" size={14} />
      </p>
      <ReleaseSummary summary={release.summary} />
    </article>
  );
}

// The state line of a running release. The user answers the question of a waiting release on its watch, not on this
// tab, so the row says that the release waits. The state comes from the last release op when its run is the run of the release.
// Another running release shows "Running".
// An interrupted op shows as an error.
const releaseState = (op: Run | null, runId: string): { text: string; error: boolean } => {
  if (op?.id !== runId) return { text: "Running", error: false };
  if (op.status === "waiting") return { text: "Waiting for an answer", error: false };
  if (op.status === "interrupted") {
    return { text: op.error ? `Interrupted: ${op.error}` : "Interrupted", error: true };
  }
  return { text: "Running", error: false };
};

function ReleaseState({ op, runId }: { op: Run | null; runId: string }) {
  const { text, error } = releaseState(op, runId);
  return <p className={error ? "run-error" : "release-state"}>{text}</p>;
}

// The name of a full row gives the short SHA and the status. Only a running release shows its state as text.
function ReleaseRow({ release, op }: { release: ReleaseListItem; op: Run | null }) {
  const id = useId();
  const sha = release.sha ? release.sha.slice(0, 7) : release.status === "running" ? "no SHA yet" : "no SHA";
  return (
    <article className="row" aria-label={`Release ${sha}, ${release.status}`}>
      <p className="card-meta">
        {release.sha && <CopyButton text={release.sha} label="Copy SHA" size={14} />}
        {/* The run of a release is an ops run: /runs/:id opens its watch. */}
        <WatchIconLink to={runPath(release.runId)} label="Open the watch" size={14} />
      </p>
      {release.status === "running" && <ReleaseState op={op} runId={release.runId} />}
      {release.status === "done" && <ReleasePublish release={release} />}
      {release.failedStep && <p className="run-error">Failed step: {release.failedStep}</p>}
      {/* The failed step is null when op_execute did not run, or when a restart lost its result (ADR 0023). */}
      {release.status === "failed" && !release.failedStep && (
        <p className="run-error">No failed step recorded. Open the watch for the cause.</p>
      )}
      {/* prsError: the supervisor could not read the PR list. A release with no sha ended with no report of the
          supervisor. A first release has no previous SHA, so it has no PR list (ADR 0023). A release with commits and no
          PRs shows only its commits, so that it does not look empty. */}
      {release.prs.length === 0 &&
        release.commits.length === 0 &&
        release.status !== "running" &&
        (release.prsError !== null ? (
          <p className="run-error">{release.prsError}</p>
        ) : (
          <p className="state">
            {release.sha === null
              ? "No report from the supervisor: no PR list."
              : release.prevSha === null
                ? "First release: no PR list."
                : "No PRs."}
          </p>
        ))}
      {release.prs.length > 0 && (
        <ul className="release-prs" aria-label="PRs">
          {release.prs.map((pr) => (
            <li key={pr.url}>
              <a href={pr.url} target="_blank" rel="noreferrer">
                #{pr.number}
              </a>{" "}
              {pr.title} <IssueLink issue={pr.issue} />
            </li>
          ))}
        </ul>
      )}
      {/* The commits on the main line that no PR brought (ADR 0023). The visible label separates them from the PRs. */}
      {release.commits.length > 0 && (
        <>
          <p id={`${id}-commits`} className="release-list-label">
            Commits with no PR
          </p>
          <ul className="release-prs" aria-labelledby={`${id}-commits`}>
            {release.commits.map((commit) => (
              <li key={commit.sha}>
                <a href={commit.url} target="_blank" rel="noreferrer">
                  <code>{commit.sha.slice(0, 12)}</code>
                </a>{" "}
                {commit.subject}
              </li>
            ))}
          </ul>
        </>
      )}
      <ReleaseSummary summary={release.summary} />
    </article>
  );
}

// The summary of the run of a release, closed at first. A release with no summary has no toggle: its run runs, or
// ended with no summary.
function ReleaseSummary({ summary }: { summary: string | null }) {
  if (!summary) return null;
  return (
    <details className="release-summary">
      <summary>Summary</summary>
      <p className="run-summary">{summary}</p>
    </details>
  );
}

// The publish check tries a failed publish again by itself, so the row has no button to publish again.
function ReleasePublish({ release }: { release: Release }) {
  return (
    <>
      <p className="card-meta">
        <PublishMeta release={release} />
      </p>
      {!release.publishedAt && release.publishError && <p className="run-error">{release.publishError}</p>}
    </>
  );
}

// The tag, its link and the publish state of a done release, as items of a card-meta line. With date false, the
// line has no publish date: a release line shows one date. A release that the migration numbered has a publishedAt but
// no tag: it was not published (ADR 0026). A publishing or failed row shows the tag that the publish will give.
function PublishMeta({ release, date = true }: { release: Release; date?: boolean }) {
  if (release.publishedAt && !release.tag) return <span className="badge badge-not-published">not published</span>;
  const tag = release.tag ?? (release.number !== null ? `release-${release.number}` : null);
  const state = release.publishedAt ? "published" : release.publishError ? "publish failed" : "publishing";
  return (
    <>
      {tag &&
        (release.githubUrl ? (
          <a href={release.githubUrl} target="_blank" rel="noreferrer">
            {tag}
          </a>
        ) : (
          <span>{tag}</span>
        ))}
      <span className={`badge badge-${state.replace(" ", "-")}`}>{state}</span>
      {date && release.publishedAt && (
        <span>
          Published <Time at={release.publishedAt} />
        </span>
      )}
    </>
  );
}

type CardProps = {
  action: OpsAction;
  // The last op of the action, or null when the action has no op.
  run: Run | null;
  // The follow-up that the row names, or null when it has none or an op of the follow-up started after the run.
  followUp: OpsAction | null;
  disabled: boolean;
  onStart: (action: OpsAction, button: HTMLButtonElement) => void;
};

function OpsCard({ action, run, followUp, disabled, onStart }: CardProps) {
  const pageTeam = useTeam();
  const id = useId();
  return (
    <article className="row" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="card-title">
        {OPS_ACTIONS[action]}
      </h2>
      {run ? (
        <>
          <p className="card-meta">
            <span>Last op</span>
            <span className={`badge badge-${run.status}`}>{run.status}</span>
            <Time at={run.createdAt} />
            <WatchIconLink to={ownerPath(run, issueTeam(run.issue)) ?? teamPath(pageTeam, "/watches")} label="Open the watch" size={14} />
          </p>
          {/* The supervisor gives a failed op the error as its summary too: the row shows that text once, as the error. */}
          {run.summary && run.summary !== run.error && <p className="run-summary">{run.summary}</p>}
          {run.error && <p className={run.status === "interrupted" ? "run-reason" : "run-error"}>{run.error}</p>}
        </>
      ) : (
        <p className="state">No op yet.</p>
      )}
      <div className="actions">
        <button type="button" className="primary" disabled={disabled} onClick={(e) => onStart(action, e.currentTarget)}>
          {OPS_ACTIONS[action]}
        </button>
      </div>
      <FollowUp followUp={followUp} disabled={disabled} onStart={onStart} />
    </article>
  );
}

// The Release button of the Releases tab, in the style of the New chat card, and the follow-up of the last release op.
// The release list shows each release, so the tab shows no last op.
function ReleaseStart({ followUp, disabled, onStart }: Omit<CardProps, "action" | "run">) {
  return (
    <>
      <button type="button" className="start-card" disabled={disabled} onClick={(e) => onStart("release", e.currentTarget)}>
        <Rocket className="icon" size={16} aria-hidden="true" focusable="false" />
        {OPS_ACTIONS.release}
      </button>
      <FollowUp followUp={followUp} disabled={disabled} onStart={onStart} />
    </>
  );
}

// An op does not start another action: the user presses the button of the follow-up (ADR 0017).
function FollowUp({ followUp, disabled, onStart }: Omit<CardProps, "action" | "run">) {
  if (!followUp) return null;
  return (
    <div className="actions">
      <p>Follow-up: {OPS_ACTIONS[followUp]}.</p>
      <button
        type="button"
        className="secondary"
        aria-label={`Follow-up: ${OPS_ACTIONS[followUp]}`}
        disabled={disabled}
        onClick={(e) => onStart(followUp, e.currentTarget)}
      >
        {OPS_ACTIONS[followUp]}
      </button>
    </div>
  );
}
