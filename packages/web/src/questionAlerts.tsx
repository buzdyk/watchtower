import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router";
import { useOpenQuestions } from "./openQuestions.tsx";
import { ownerPath } from "./owner.ts";
import { teamPath, useTeam } from "./team.tsx";
import { loaded } from "./useLive.ts";

export const APP_NAME = "Watch Tower";
const QUESTIONS_PATH = "/inbox/questions";

// The browser API, or null when the browser has none.
const notifications = (): typeof Notification | null =>
  typeof window !== "undefined" && "Notification" in window ? window.Notification : null;

// What the page knows of the notifications in this session: "untried" before the first notification,
// "shown" after one, "failed" when the constructor threw. The cause of a failure is the browser, so
// "failed" stays until the page loads again.
type Delivery = "untried" | "shown" | "failed";
let delivery: Delivery = "untried";
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
function markDelivery(value: Delivery) {
  if (delivery === value || delivery === "failed") return;
  delivery = value;
  for (const listener of listeners) listener();
}
const useDelivery = () => useSyncExternalStore(subscribe, () => delivery);

// Sets the value back to "untried", for the tests.
export function resetDelivery() {
  delivery = "untried";
}

// The count in the title. A failed load adds "?": "(?)" when no load gave data, "(2?)" when the count
// is from an older load.
function titleOf(count: number | undefined, failed: boolean): string {
  if (failed) return `(${count ?? ""}?) ${APP_NAME}`;
  return count ? `(${count}) ${APP_NAME}` : APP_NAME;
}

// Tells the user that a run waits: the count of the questions of the team of the context that wait in the document
// title, and a browser notification for each new question of that team that waits. The questions of the first load do not notify: the user
// sees them on the page. A question that the agent auto-resolved never waits, so it does not notify.
export function useQuestionAlerts() {
  const live = useOpenQuestions();
  const { data, error } = live;
  // The questions of a load of this mount. The saved list of an earlier mount (useLive) gives the count of the title
  // and no start state: no notification comes from the difference between the saved list and the first load.
  const fresh = loaded(live);
  const navigate = useNavigate();
  const team = useTeam();
  const seen = useRef<{ team: string; ids: Set<string> } | null>(null);

  const title = titleOf(data?.length, error !== undefined);
  useEffect(() => {
    document.title = title;
  }, [title]);
  useEffect(() => () => void (document.title = APP_NAME), []);

  // A failed load keeps the data of the last load, so this effect does not run again and does not
  // notify for old questions.
  useEffect(() => {
    if (!fresh) return;
    // The first load of a team, also after a switch of the team, does not notify.
    const first = seen.current?.team !== team;
    if (first) seen.current = { team, ids: new Set() };
    const ids = seen.current!.ids;
    const added = fresh.filter((q) => !ids.has(q.id));
    for (const q of added) ids.add(q.id);
    const api = notifications();
    if (first || !api || api.permission !== "granted") return;
    for (const q of added) {
      let n: Notification;
      try {
        // With the tag, a second tab replaces the notification of this question and does not add one.
        // A question in a watch without an issue names the watch.
        n = new api(`${q.issue ?? "A watch"} waits for an answer`, { body: q.question, tag: q.id });
      } catch {
        // Chrome on Android notifies only from a service worker, so the constructor throws. The title
        // still counts, and the questions page tells the user.
        markDelivery("failed");
        return;
      }
      markDelivery("shown");
      // A question without an issue opens its watch or its chat: the alert names no issue to find on the questions page.
      const path = q.issue ? teamPath(q.team, QUESTIONS_PATH) : (ownerPath(q, q.team) ?? teamPath(team, QUESTIONS_PATH));
      n.onclick = () => {
        window.focus();
        void navigate(path);
        n.close();
      };
    }
  }, [fresh, navigate, team]);
}

// Asks the browser for permission to notify. The button shows only while the user has not decided:
// after a grant or a denial, the browser keeps the choice. In place of the button, a status line says
// why notifications are on or off. The status line is a live region, so a screen reader reads the
// answer of the user after the button goes.
export function NotifyButton() {
  const api = notifications();
  // The user can change the permission in the settings of the site, so each render reads it again.
  const permission = api?.permission;
  const [, setAsked] = useState(0);
  const delivered = useDelivery();
  const ask = async () => {
    if (!api) return;
    try {
      // An old Safari has only the callback form and returns undefined. Then the next load shows the
      // answer.
      await api.requestPermission();
    } catch {
      // The status line shows the permission that the browser has now.
    } finally {
      setAsked((n) => n + 1);
    }
  };
  let status: string | null = null;
  // jsdom and old browsers have no isSecureContext. Then the check uses the API only.
  if (typeof window !== "undefined" && window.isSecureContext === false) {
    status = "Browser notifications need HTTPS or localhost.";
  } else if (!api || delivered === "failed") {
    status = "This browser cannot show notifications from a page.";
  } else if (permission === "denied") {
    status = "Notifications are blocked in this browser.";
  } else if (permission === "granted") {
    // Chrome on Android throws at the first notification, so "on" waits for one notification.
    status = delivered === "shown" ? "Notifications are on." : "Notifications are allowed.";
  }
  return (
    <>
      {status === null && (
        <p>
          <button type="button" className="secondary" onClick={() => void ask()}>
            Notify me of new questions
          </button>
        </p>
      )}
      <p role="status">{status}</p>
    </>
  );
}
