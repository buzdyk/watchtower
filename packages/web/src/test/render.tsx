import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { vi } from "vitest";
import type { Question, Run, Session } from "@watchtower/contract";
import { App } from "../App.tsx";
import { ClientProvider, type WebClient } from "../client.tsx";

export function fakeClient(overrides: {
  open?: () => Promise<Question[]>;
  answered?: () => Promise<Question[]>;
  sessions?: () => Promise<Session[]>;
  answer?: WebClient["questions"]["answer"];
  runs?: () => Promise<Run[]>;
  createRun?: WebClient["runs"]["create"];
} = {}) {
  const open = overrides.open ?? (() => Promise.resolve([]));
  const answered = overrides.answered ?? (() => Promise.resolve([]));
  return {
    questions: {
      list: vi.fn<WebClient["questions"]["list"]>((params = {}) =>
        params.status === "answered" ? answered() : open(),
      ),
      answer: vi.fn<WebClient["questions"]["answer"]>(
        overrides.answer ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
    },
    sessions: {
      list: vi.fn<WebClient["sessions"]["list"]>(overrides.sessions ?? (() => Promise.resolve([]))),
    },
    runs: {
      list: vi.fn<WebClient["runs"]["list"]>(overrides.runs ?? (() => Promise.resolve([]))),
      create: vi.fn<WebClient["runs"]["create"]>(
        overrides.createRun ?? (() => Promise.reject(new Error("not stubbed"))),
      ),
    },
  } satisfies WebClient;
}

export function renderApp(client: WebClient, path = "/") {
  return render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </ClientProvider>,
  );
}
