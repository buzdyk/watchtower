import { type MouseEvent, type ReactNode, useId } from "react";
import { useHref, useNavigate } from "react-router";
import type { Ask, InProgressWatch, RunKind } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { useOpenAsks } from "../openAsks.tsx";
import { useOpenSightings } from "../openSightings.tsx";
import { latestKindOf, STAGES, stageOf } from "../stages.ts";
import { topicsOf } from "../topics.ts";
import { type Live, useLive } from "../useLive.ts";

// The live work as a watchtower scene, at the top of the Dashboard. The theme is a skin over the real names: each
// picture comes from the story, and each tooltip and accessible name uses the Glossary terms. The open sightings are
// marks on the horizon. Each issue watch that is not done is a party in the field, in the zone of its stage, as the
// Watches pages place it. Its open questions, unfiled extractions and open asks, and an interrupted or a failed newest
// run, are figures on the party and on the tower. Chats, ops and check watches stay on their Watches pages.

// The scene scales to the width of the page. The tower is in the middle, the field is below the horizon.
const WIDTH = 480;
const HEIGHT = 240;
const HORIZON = 60;
const TOWER = { x: 220, w: 40, top: 30 };
const DOOR = { x: 230, y: 198, w: 20, h: HEIGHT - 198 };

// The places in each zone of the field, to the left and the right of the tower. A zone with more watches than places
// shows a "+N" mark in its last place, with a link to its Watches page.
type ScenicStage = Exclude<keyof typeof STAGES, "chats">;
const ZONES: Record<ScenicStage, { y: number; xs: number[] }> = {
  scoping: { y: 96, xs: [32, 96, 160, 320, 384, 448] },
  dev: { y: 150, xs: [32, 96, 160, 320, 384, 448] },
  handoff: { y: 206, xs: [96, 160, 320, 384] },
};
const MARK_XS = [20, 56, 92, 128, 164, 316, 352, 388, 424, 460];
const SEALS = [
  { x: 235, y: 207 },
  { x: 245, y: 207 },
  { x: 235, y: 217 },
  { x: 245, y: 217 },
];

const plural = (count: number, one: string, more: string) => `${count} ${count === 1 ? one : more}`;

// The watches that the scene shows: an issue watch that is not a chat. An ops or a check watch has no issue (the api
// refuses one), so it is in Chats.
function sceneStage(watch: InProgressWatch): ScenicStage | null {
  const stage = stageOf(watch);
  return stage === "chats" ? null : stage;
}

// The first places of a zone, and the number of watches that do not fit.
function fit<T>(list: T[], places: number): { shown: T[]; more: number } {
  if (list.length <= places) return { shown: list, more: 0 };
  return { shown: list.slice(0, places - 1), more: list.length - (places - 1) };
}

export function LiveScene() {
  const client = useClient();
  const inProgress = useLive(() => client.inProgress.list(), topicsOf("inProgress"));
  const sightings = useOpenSightings();
  const asks = useOpenAsks();

  if (inProgress.error && !inProgress.data) {
    return (
      <p className="state state-error" role="alert">
        Could not load the live work.
      </p>
    );
  }

  const watches = (inProgress.data ?? []).flatMap((w) => {
    const stage = sceneStage(w);
    return stage ? [{ watch: w, stage }] : [];
  });
  const ids = new Set(watches.map((w) => w.watch.id));
  const issueOf = new Map(watches.map((w) => [w.watch.id, w.watch.issue!]));
  const openAsks = (asks.data ?? []).filter((a) => ids.has(a.watchId));
  const asksOf = (id: string) => openAsks.filter((a) => a.watchId === id).length;
  const marks = fit(sightings.data ?? [], MARK_XS.length);
  const seals = fit(openAsks, SEALS.length);
  const empty = inProgress.data && sightings.data && watches.length === 0 && sightings.data.length === 0;

  return (
    <figure className="scene" aria-label="Live work">
      {inProgress.error && (
        <p className="state state-error" role="status">
          Could not refresh the live work. Showing the last data.
        </p>
      )}
      <LoadStatus live={sightings} what="open sightings" />
      <LoadStatus live={asks} what="open asks" unknown="The number of open asks is not known." />
      <svg className="scene-svg" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="group" aria-label="Scene">
        <rect className="scene-sky" x={0} y={0} width={WIDTH} height={HORIZON} />
        <rect className="scene-field" x={0} y={HORIZON} width={WIDTH} height={HEIGHT - HORIZON} />
        <line className="scene-horizon" x1={0} y1={HORIZON} x2={WIDTH} y2={HORIZON} />
        <Tower />
        <g className="scene-marks" role="group" aria-label="Open sightings">
          {marks.shown.map((s, i) => (
            <g key={s.id} transform={`translate(${MARK_XS[i]} ${HORIZON})`}>
              <Figure to="/inbox/routing" name={`${s.issue} · open sighting`} ring={{ x: -5, y: -20, w: 18, h: 22 }}>
                <SightingMark />
              </Figure>
            </g>
          ))}
          {marks.more > 0 && (
            <More
              x={MARK_XS.at(-1)!}
              y={HORIZON - 6}
              to="/inbox/routing"
              name={plural(marks.more, "more open sighting", "more open sightings")}
              count={marks.more}
            />
          )}
        </g>
        {(Object.keys(ZONES) as ScenicStage[]).map((stage) => {
          const zone = ZONES[stage];
          const { shown, more } = fit(
            watches.filter((w) => w.stage === stage).map((w) => w.watch),
            zone.xs.length,
          );
          return (
            <g key={stage} className={`scene-zone scene-zone-${stage}`} role="group" aria-label={STAGES[stage].title}>
              {shown.map((w, i) => (
                <Party key={w.id} watch={w} stage={stage} asks={asksOf(w.id)} x={zone.xs[i]!} y={zone.y} />
              ))}
              {more > 0 && (
                <More
                  x={zone.xs.at(-1)!}
                  y={zone.y}
                  to={`/watches/${stage}`}
                  name={`${plural(more, "more watch", "more watches")} in ${STAGES[stage].title}`}
                  count={more}
                />
              )}
            </g>
          );
        })}
        <g className="scene-seals" role="group" aria-label="Open asks">
          {seals.shown.map((a, i) => (
            <g key={a.id} transform={`translate(${SEALS[i]!.x} ${SEALS[i]!.y})`}>
              <Figure to="/inbox/asks" name={askName(a, issueOf.get(a.watchId)!)} ring={{ x: -5, y: -5, w: 10, h: 10 }}>
                <Seal />
              </Figure>
            </g>
          ))}
          {seals.more > 0 && (
            <More
              x={DOOR.x + DOOR.w + 12}
              y={DOOR.y + 22}
              to="/inbox/asks"
              name={plural(seals.more, "more open ask", "more open asks")}
              count={seals.more}
            />
          )}
        </g>
        {empty && (
          <text className="scene-empty" x={110} y={150} textAnchor="middle" dominantBaseline="central">
            No live work.
          </text>
        )}
      </svg>
      <Legend />
    </figure>
  );
}

// The state of a list that the scene shows, when it did not load. Without data, the scene shows none of its figures:
// the marks read sightings.data, and the seals and the names of the parties read asks.data. "No live work." needs
// sightings.data.
function LoadStatus({ live, what, unknown }: { live: Pick<Live<unknown>, "data" | "error">; what: string; unknown?: string }) {
  if (!live.error) return null;
  return (
    <p className="state state-error" role="status">
      {live.data ? `Could not refresh the ${what}. Showing the last data.` : [`Could not load the ${what}.`, unknown].filter(Boolean).join(" ")}
    </p>
  );
}

const askName = (ask: Ask, issue: string) => `${issue} · open ask · ${ask.title}`;

// The kind of the newest run, as the Glossary names it, for example "scoping run".
const runName = (kind: RunKind | null) => (kind ? `${kind} run` : "no run");

// The name of a party: the issue, the newest run with its status, and what waits for the user, for example
// "WT-12 · scoping run · running · 1 open question".
function partyName(watch: InProgressWatch, asks: number): string {
  const run = watch.latestRun;
  return [
    watch.issue,
    runName(latestKindOf(watch)),
    run?.status,
    watch.openQuestions > 0 && plural(watch.openQuestions, "open question", "open questions"),
    watch.unfiledExtractions > 0 && plural(watch.unfiledExtractions, "unfiled extraction", "unfiled extractions"),
    asks > 0 && plural(asks, "open ask", "open asks"),
  ]
    .filter(Boolean)
    .join(" · ");
}

// A party at its place, and the figures on it. Each figure is a link of its own: a link in a link is not a link.
function Party({ watch, stage, asks, x, y }: { watch: InProgressWatch; stage: ScenicStage; asks: number; x: number; y: number }) {
  const to = `/watches/${encodeURIComponent(watch.id)}`;
  const issue = watch.issue!;
  const kind = latestKindOf(watch);
  const status = watch.latestRun?.status;
  // A pigeon flies to the tower. The flare is on the far side, so that the two figures do not cover each other.
  const toTower = x < WIDTH / 2 ? 1 : -1;
  return (
    <g className="scene-party" transform={`translate(${x} ${y})`}>
      <Figure to={to} name={partyName(watch, asks)} ring={{ x: -15, y: -14, w: 32, h: 40 }}>
        <PartyShape picture={pictureOf(stage, kind)} />
        <text className="scene-label" x={0} y={20} textAnchor="middle">
          {issue}
        </text>
      </Figure>
      {watch.openQuestions > 0 && (
        <g transform={`translate(${-15 * toTower} -24)`}>
          <Figure to="/inbox/questions" name={`${issue} · ${plural(watch.openQuestions, "open question", "open questions")}`} ring={{ x: -6, y: -6, w: 12, h: 18 }}>
            <Flare />
          </Figure>
        </g>
      )}
      {watch.unfiledExtractions > 0 && (
        <g transform={`translate(${16 * toTower} -24)`}>
          <Figure
            to="/inbox/extractions"
            name={`${issue} · ${plural(watch.unfiledExtractions, "unfiled extraction", "unfiled extractions")}`}
            ring={{ x: -7, y: -6, w: 14, h: 12 }}
          >
            <Pigeon dir={toTower} />
          </Figure>
        </g>
      )}
      {status === "interrupted" && (
        <g transform="translate(0 -24)">
          <Figure to={to} name={`${issue} · newest run interrupted · ${runName(kind)}`} ring={{ x: -9, y: -7, w: 18, h: 16 }}>
            <StormCloud />
          </Figure>
        </g>
      )}
      {status === "failed" && (
        <g transform="translate(13 2)">
          <Figure to={to} name={`${issue} · newest run failed · ${runName(kind)}`} ring={{ x: -2, y: -1, w: 14, h: 10 }}>
            <FallenFlag />
          </Figure>
        </g>
      )}
    </g>
  );
}

type Picture = "scouts" | "work" | "report" | "cart";

function pictureOf(stage: ScenicStage, kind: RunKind | null): Picture {
  if (stage === "scoping") return "scouts";
  if (stage === "dev") return "work";
  return kind === "merge" ? "cart" : "report";
}

// A link in the scene. The router moves to the page, as a Link does. The ring shows the focus, and its fill takes the
// clicks between the shapes. The title is the tooltip and the name. With an aria-label too, Chromium reads the title as
// the description, and a screen reader reads the name two times.
function Figure({ to, name, ring, children }: { to: string; name: string; ring: { x: number; y: number; w: number; h: number }; children: ReactNode }) {
  const navigate = useNavigate();
  const href = useHref(to);
  const titleId = useId();
  const onClick = (e: MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    void navigate(to);
  };
  return (
    <a className="scene-figure" href={href} aria-labelledby={titleId} onClick={onClick}>
      <title id={titleId}>{name}</title>
      <rect className="scene-ring" x={ring.x} y={ring.y} width={ring.w} height={ring.h} rx={3} />
      {children}
    </a>
  );
}

function More({ x, y, to, name, count }: { x: number; y: number; to: string; name: string; count: number }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <Figure to={to} name={name} ring={{ x: -13, y: -9, w: 26, h: 18 }}>
        <text className="scene-more" x={0} y={0} textAnchor="middle" dominantBaseline="central" aria-hidden="true">
          +{count}
        </text>
      </Figure>
    </g>
  );
}

function Tower() {
  const { x, w, top } = TOWER;
  const merlons = [0, 1, 2, 3].map((i) => x - 4 + i * 13);
  return (
    <g className="scene-tower" aria-hidden="true">
      <rect x={x} y={top} width={w} height={HEIGHT - top} />
      <rect x={x - 4} y={top - 6} width={w + 8} height={10} />
      {merlons.map((mx) => (
        <rect key={mx} x={mx} y={top - 14} width={8} height={9} />
      ))}
      <rect className="scene-window" x={x + w / 2 - 4} y={top + 16} width={8} height={12} rx={4} />
      <rect className="scene-door" x={DOOR.x} y={DOOR.y} width={DOOR.w} height={DOOR.h} rx={8} />
    </g>
  );
}

// A figure of a person, standing at x: a head, a body and two legs.
function Person({ x }: { x: number }) {
  return (
    <g className="scene-person">
      <circle cx={x} cy={-9} r={2.6} />
      <path d={`M${x},-6 L${x},2 M${x - 3},-3 L${x + 3},-3 M${x},2 L${x - 2.5},8 M${x},2 L${x + 2.5},8`} />
    </g>
  );
}

function PartyShape({ picture }: { picture: Picture }) {
  switch (picture) {
    case "scouts":
      return (
        <g className="scene-picture-scouts">
          <Person x={-7} />
          <Person x={9} />
          <rect className="scene-map" x={-3} y={-6} width={8} height={6} />
          <path className="scene-map-line" d="M1,-6 L1,0" />
        </g>
      );
    case "work":
      return (
        <g className="scene-picture-work">
          <Person x={-9} />
          <Person x={0} />
          <Person x={9} />
          <path className="scene-tool" d="M12,-3 L15,-9 M13,-10 L17,-8" />
        </g>
      );
    case "report":
      return (
        <g className="scene-picture-report">
          <Person x={-7} />
          <Person x={3} />
          <rect className="scene-report" x={6} y={-6} width={7} height={9} />
          <path className="scene-report-line" d="M7.5,-3 L11.5,-3 M7.5,0 L11.5,0" />
        </g>
      );
    case "cart":
      return (
        <g className="scene-picture-cart">
          <Person x={-10} />
          <Person x={-2} />
          <rect className="scene-cart" x={2} y={-3} width={13} height={7} />
          <circle className="scene-wheel" cx={5} cy={6} r={2.4} />
          <circle className="scene-wheel" cx={12} cy={6} r={2.4} />
        </g>
      );
  }
}

function SightingMark() {
  return (
    <g className="scene-mark">
      <path className="scene-mark-pole" d="M0,0 L0,-16" />
      <path className="scene-mark-flag" d="M0,-16 L10,-12.5 L0,-9 Z" />
    </g>
  );
}

function Flare() {
  return (
    <g>
      <path className="scene-flare-trail" d="M0,10 L0,3" />
      <circle className="scene-flare" cx={0} cy={0} r={3.5} />
    </g>
  );
}

function Pigeon({ dir }: { dir: 1 | -1 }) {
  return (
    <g className="scene-pigeon" transform={`scale(${dir} 1)`}>
      <ellipse cx={0} cy={0} rx={4.5} ry={2.5} />
      <circle cx={4.5} cy={-1.5} r={1.8} />
      <path d="M-1,-1 L-4,-5 L2,-1 Z" />
    </g>
  );
}

function StormCloud() {
  return (
    <g>
      <g className="scene-cloud">
        <circle cx={-4} cy={0} r={3.5} />
        <circle cx={1} cy={-2} r={4.5} />
        <circle cx={5} cy={0.5} r={3} />
        <rect x={-4} y={0} width={9} height={3.5} />
      </g>
      <path className="scene-bolt" d="M1,3 L-1,6 L1.5,6 L-0.5,9" />
    </g>
  );
}

function FallenFlag() {
  return (
    <g>
      <path className="scene-mark-pole" d="M0,6 L11,6" />
      <path className="scene-fallen" d="M7,6 L11,6 L9,0.5 Z" />
    </g>
  );
}

function Seal() {
  return <circle className="scene-seal" cx={0} cy={0} r={3.6} />;
}

// The pictures and their terms. The legend shows each picture once, in a small drawing of its own.
const LEGEND: { picture: ReactNode; box: string; text: string }[] = [
  { picture: <SightingMark />, box: "-4 -18 16 20", text: "Mark on the horizon: open sighting" },
  { picture: <PartyShape picture="scouts" />, box: "-12 -13 24 22", text: "Scouts with a map: watch in Scoping" },
  { picture: <PartyShape picture="work" />, box: "-12 -13 30 22", text: "Work party: watch in Dev" },
  { picture: <PartyShape picture="report" />, box: "-12 -13 26 22", text: "Party with a report: watch in Handoff, newest run handoff or answer" },
  { picture: <PartyShape picture="cart" />, box: "-14 -13 32 22", text: "Party with a supply cart: watch in Handoff, newest run merge" },
  { picture: <Flare />, box: "-5 -5 10 16", text: "Flare: open question" },
  { picture: <Pigeon dir={1} />, box: "-6 -6 13 10", text: "Pigeon: unfiled extraction" },
  { picture: <Seal />, box: "-5 -5 10 10", text: "Seal on the tower door: open ask" },
  { picture: <StormCloud />, box: "-8 -7 15 17", text: "Storm cloud: newest run interrupted" },
  { picture: <FallenFlag />, box: "-1 0 13 8", text: "Fallen flag: newest run failed" },
];

function Legend() {
  return (
    <figcaption className="scene-legend">
      {LEGEND.map((item) => (
        <span key={item.text} className="scene-legend-item">
          <svg className="scene-legend-icon" viewBox={item.box} aria-hidden="true">
            {item.picture}
          </svg>
          {item.text}
        </span>
      ))}
    </figcaption>
  );
}
