import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useOpenQuestions } from "./openQuestions.tsx";

export const APP_NAME = "Watch Tower";
const QUESTIONS_PATH = "/inbox/questions";

// The browser API, or null when the browser has none.
const notifications = (): typeof Notification | null =>
  typeof window !== "undefined" && "Notification" in window ? window.Notification : null;

// Tells the user that a run waits: the count of open questions in the document title, and a browser
// notification for each new open question. The questions of the first load do not notify: the user
// sees them on the page. A question that the agent auto-resolved is never open, so it does not notify.
export function useQuestionAlerts() {
  const { data } = useOpenQuestions();
  const navigate = useNavigate();
  const seen = useRef<Set<string> | null>(null);

  const count = data?.length ?? 0;
  useEffect(() => {
    document.title = count > 0 ? `(${count}) ${APP_NAME}` : APP_NAME;
  }, [count]);
  useEffect(() => () => void (document.title = APP_NAME), []);

  useEffect(() => {
    if (!data) return;
    const first = seen.current === null;
    seen.current ??= new Set();
    const fresh = data.filter((q) => !seen.current!.has(q.id));
    for (const q of fresh) seen.current.add(q.id);
    const api = notifications();
    if (first || !api || api.permission !== "granted") return;
    for (const q of fresh) {
      let n: Notification;
      try {
        // The tag replaces a second notification for the same question.
        n = new api(`${q.issue} waits for an answer`, { body: q.question, tag: q.id });
      } catch {
        // Chrome on Android notifies only from a service worker, so the constructor throws. The title still counts.
        return;
      }
      n.onclick = () => {
        window.focus();
        void navigate(QUESTIONS_PATH);
        n.close();
      };
    }
  }, [data, navigate]);
}

// Asks the browser for permission to notify. It shows only while the user has not decided: after a
// grant or a denial, the browser keeps the choice.
export function NotifyButton() {
  const api = notifications();
  const [permission, setPermission] = useState(api?.permission);
  if (!api || permission !== "default") return null;
  const ask = async () => setPermission(await api.requestPermission());
  return (
    <p>
      <button type="button" className="secondary" onClick={() => void ask()}>
        Notify me of new questions
      </button>
    </p>
  );
}
