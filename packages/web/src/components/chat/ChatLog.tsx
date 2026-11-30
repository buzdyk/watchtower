import { useId, useState, type ReactNode } from "react";
import { Check, X } from "lucide-react";
import type { Exchange, ExchangeLabel, LabelValue, Message, MessageSubagent, Watch } from "@watchtower/contract";
import { BoxToggle, boxKey, useBoxOpen, type Box } from "../ChatBox.tsx";
import { CopyButton } from "../CopyButton.tsx";
import { Markdown } from "../Markdown.tsx";
import { Time } from "../Time.tsx";
import { errorText } from "../../errorText.ts";
import { SuggestionList, type PickFacts } from "../../pages/Suggestions.tsx";
import { entryKey, firstLine, type Entry } from "./entries.ts";

// The messages of one subagent, newest first.
type SubagentGroup = { kind: "subagent"; subagent: MessageSubagent; messages: Message[] };

type ChatLogProps = {
  entries: Entry[];
  facts: PickFacts | null;
  // The minimized or open state of a box, by its key.
  box: (key: string) => Box;
  onStarted: (watch: Watch) => void;
  // The mark controls, by the ID of the agent message that ends the turn of each closed exchange. None: no control.
  marks?: ReadonlyMap<string, MarkTarget>;
  onMark?: (exchangeId: string, value: LabelValue | null) => Promise<void>;
};

// The questions are in the Inbox tab, not in the log.
export function ChatLog({ entries, facts, box, onStarted, marks, onMark }: ChatLogProps) {
  const shown = entries.filter((e) => e.kind !== "question");
  return (
    // The log does not announce: a load re-renders its entries, and a subagent group moves to the top with each
    // new message, so the log would read old messages again. ChatNews reads each new message once.
    <div role="log" aria-label="Messages" aria-live="off">
      {shown.length === 0 ? (
        <p className="state">No messages yet.</p>
      ) : (
        <ol className="stack chat">
          {groupSubagents(shown).map((e) => (
            <li key={e.kind === "subagent" ? `subagent-${e.subagent.id}` : entryKey(e)}>
              {e.kind === "subagent" ? (
                <SubagentMessages group={e} box={box} />
              ) : e.kind === "prompt" ? (
                <UserMessage text={e.run.prompt} createdAt={e.run.createdAt} />
              ) : e.kind === "suggestion" ? (
                <SuggestionList
                  suggestion={e.suggestion}
                  facts={facts}
                  onStarted={onStarted}
                  box={box(boxKey("suggestion", e.suggestion.id))}
                />
              ) : e.kind === "message" ? (
                e.message.author === "user" ? (
                  <UserMessage text={e.message.text} createdAt={e.message.createdAt} withdrawn={e.message.withdrawnAt !== null} />
                ) : (
                  <AgentMessage message={e.message} box={box(boxKey("message", e.message.id))}>
                    {onMark && marks?.has(e.message.id) && <MarkControl target={marks.get(e.message.id)!} onMark={onMark} />}
                  </AgentMessage>
                )
              ) : null}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

// The mark of the user on the turn of a closed exchange: the exchange, and the value of its mark, or null for no mark.
export type MarkTarget = { exchangeId: string; value: LabelValue | null };

// The mark target of each closed exchange, by the ID of the last message of the main agent of its run with createdAt
// in (startedAt, endedAt]. A closed exchange with no such message gets no target. A subagent message and a note of the
// runner are not targets: the reply of the exchange leaves the notes out too.
export function markTargets(entries: Entry[], { exchanges, labels }: { exchanges: Exchange[]; labels: ExchangeLabel[] }): Map<string, MarkTarget> {
  const agent = entries.flatMap((e) =>
    e.kind === "message" && e.message.author === "agent" && !e.message.subagent && !e.message.note ? [e.message] : [],
  );
  const targets = new Map<string, MarkTarget>();
  for (const x of exchanges) {
    const from = Date.parse(x.startedAt);
    const to = Date.parse(x.endedAt);
    let last: Message | undefined;
    for (const m of agent) {
      const at = Date.parse(m.createdAt);
      if (m.runId === x.runId && at > from && at <= to && (!last || at >= Date.parse(last.createdAt))) last = m;
    }
    if (!last) continue;
    const value = labels.find((l) => l.exchangeId === x.id && l.source === "mark")?.value ?? null;
    targets.set(last.id, { exchangeId: x.id, value });
  }
  return targets;
}

// The mark of the user on the turn: a toggle pair. Check puts right, X puts missed. A press on the current
// value clears the mark.
function MarkControl({ target, onMark }: { target: MarkTarget; onMark: (exchangeId: string, value: LabelValue | null) => Promise<void> }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The buttons keep the focus during the write: they are aria-disabled then, not disabled. A press while sending
  // sends nothing.
  const press = async (value: LabelValue) => {
    if (sending) return;
    setSending(true);
    setError(null);
    try {
      await onMark(target.exchangeId, target.value === value ? null : value);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };
  const buttons = [
    { value: "right" as const, label: "Right", Icon: Check },
    { value: "missed" as const, label: "Missed", Icon: X },
  ];
  return (
    <div className="mark-control" role="group" aria-label="Mark the turn">
      {buttons.map(({ value, label, Icon }) => (
        <button
          key={value}
          type="button"
          className="icon-button"
          aria-label={label}
          title={label}
          aria-pressed={target.value === value}
          aria-disabled={sending || undefined}
          onClick={() => void press(value)}
        >
          <Icon size={16} aria-hidden="true" />
        </button>
      ))}
      {error && (
        <p className="state-error" role="alert">
          Could not mark the turn: {error}
        </p>
      )}
    </div>
  );
}

// The messages of each subagent go into one group, at the place of the newest message of the subagent.
// The other entries stay as they are.
function groupSubagents(entries: Entry[]): (Entry | SubagentGroup)[] {
  const items: (Entry | SubagentGroup)[] = [];
  const groups = new Map<string, SubagentGroup>();
  for (const e of entries) {
    const subagent = e.kind === "message" ? e.message.subagent : null;
    if (e.kind !== "message" || !subagent) {
      items.push(e);
      continue;
    }
    const group = groups.get(subagent.id);
    if (group) {
      group.messages.push(e.message);
    } else {
      const added: SubagentGroup = { kind: "subagent", subagent, messages: [e.message] };
      groups.set(subagent.id, added);
      items.push(added);
    }
  }
  return items;
}

// A withdrawn message went to no agent.
function UserMessage({ text, createdAt, withdrawn = false }: { text: string; createdAt: string; withdrawn?: boolean }) {
  return (
    <article className={withdrawn ? "row message message-user message-withdrawn" : "row message message-user"} aria-label="Your message">
      <p className="card-meta">
        <span>You</span>
        <Time at={createdAt} />
        {withdrawn && <span className="badge">withdrawn</span>}
        <CopyButton text={text.trim()} size={14} />
      </p>
      <p className="message-text">{text.trim()}</p>
    </article>
  );
}

// Collapsed at first. The key of its list item keeps the element, so a load keeps it open or closed.
function SubagentMessages({ group: { subagent, messages }, box }: { group: SubagentGroup; box: (key: string) => Box }) {
  return (
    <details className="row subagent">
      <summary>
        {subagent.label} · {plural(messages.length, "message", "messages")}
      </summary>
      <ol className="stack subagent-messages">
        {messages.map((m) => (
          <li key={m.id}>
            <AgentMessage message={m} box={box(boxKey("message", m.id))} />
          </li>
        ))}
      </ol>
    </details>
  );
}

// An agent message starts open. Minimized, it shows the label and its first line. The text describes the eye button:
// the full text when the box is open, the first line when it is minimized.
// children: the mark control of the turn, in the box of the message and shown also when the message is minimized.
function AgentMessage({ message, box, children }: { message: Message; box: Box; children?: ReactNode }) {
  const bodyId = useId();
  const { open, toggle } = useBoxOpen(box, true);
  const lineId = `${bodyId}-line`;
  const label = message.subagent?.label ?? "Agent";
  const line = firstLine(message.text);
  return (
    <article className="row message" aria-label={message.subagent ? "Subagent message" : "Agent message"}>
      <div className="box-head">
        {open ? (
          <p className="card-meta">
            <span>{label}</span>
            <Time at={message.createdAt} />
            <CopyButton text={message.text} size={14} />
          </p>
        ) : (
          <p className="card-meta box-line">
            <span>{label}</span>
            <span id={lineId} className="box-line-text">
              {line}
            </span>
            <CopyButton text={message.text} size={14} />
          </p>
        )}
        <BoxToggle open={open} controls={bodyId} describedBy={open ? bodyId : lineId} onToggle={toggle} />
      </div>
      <div id={bodyId} hidden={!open}>
        {/* The message has no card title, so its headings go below the page title. */}
        <Markdown text={message.text} top={2} />
      </div>
      {children}
    </article>
  );
}

const plural = (count: number, one: string, more: string) => `${count} ${count === 1 ? one : more}`;
