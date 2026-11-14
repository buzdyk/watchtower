import { useState } from "react";
import { Link } from "react-router";
import type { ChatListItem } from "@watchtower/contract";
import { useClient } from "../client.tsx";
import { PageState } from "../components/PageBody.tsx";
import { StartWatchDialog } from "../components/StartWatchDialog.tsx";
import { TeamCheckouts } from "../components/RunnerRow.tsx";
import { Time } from "../components/Time.tsx";
import { useTeams } from "../runners.tsx";
import { topicsOf } from "../topics.ts";
import { useLive } from "../useLive.ts";

// The chats (ADR 0038), newest first: the open ones, or the closed ones. A chat reads the primary checkout of the
// runner of its team, so the page shows the state of each checkout. The filters are outside the keyed list, so a
// filter button keeps the focus when the list changes. The start button is on the line of the title.
export function ChatsPage() {
  const [closed, setClosed] = useState(false);
  return (
    <section className="page" aria-labelledby="page-title">
      <div className="page-head">
        <h1 id="page-title" tabIndex={-1}>
          Chats
        </h1>
        <StartWatchDialog />
      </div>
      {!closed && <TeamCheckouts />}
      <div className="filters" role="group" aria-label="Chats">
        <button type="button" className="filter" aria-pressed={!closed} onClick={() => setClosed(false)}>
          Open
        </button>
        <button type="button" className="filter" aria-pressed={closed} onClick={() => setClosed(true)}>
          Closed
        </button>
      </div>
      {/* A new list for each filter, so the chats of the other filter do not show. */}
      <ChatList key={String(closed)} closed={closed} />
    </section>
  );
}

function ChatList({ closed }: { closed: boolean }) {
  const client = useClient();
  const state = useLive(() => client.chats.list({ closed }), topicsOf("chats"));
  const teams = useTeams();
  return (
    <PageState state={state} empty={closed ? "No closed chats." : "No open chats."}>
      {(rows) => (
        <ul className="stack" aria-label={closed ? "Closed chats" : "Open chats"}>
          {rows.map((chat) => (
            <li key={chat.id}>
              <ChatRow chat={chat} showTeam={teams.length > 1} />
            </li>
          ))}
        </ul>
      )}
    </PageState>
  );
}

// One chat: the first line of its prompt, the status of its latest run, its unfiled extractions and its start.
function ChatRow({ chat, showTeam }: { chat: ChatListItem; showTeam: boolean }) {
  return (
    <article className="row" aria-label={chat.title}>
      <h2 className="row-title">
        <Link to={`/chats/${encodeURIComponent(chat.id)}`}>{chat.title}</Link>
      </h2>
      <p className="card-meta">
        {chat.latestRun && <span className={`badge badge-${chat.latestRun.status}`}>{chat.latestRun.status}</span>}
        {chat.unfiled > 0 && <span className="badge">{chat.unfiled} unfiled</span>}
        {showTeam && <span>{chat.team}</span>}
        <span>
          Started <Time at={chat.createdAt} />
        </span>
        {chat.closedAt && (
          <span>
            Closed <Time at={chat.closedAt} />
          </span>
        )}
      </p>
    </article>
  );
}
