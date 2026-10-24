import { Route, Routes } from "react-router";
import { Layout } from "./components/Layout.tsx";
import { OpenQuestionsProvider } from "./openQuestions.tsx";
import { AgentsPage } from "./pages/AgentsPage.tsx";
import { DecisionsPage } from "./pages/DecisionsPage.tsx";
import { InboxPage } from "./pages/InboxPage.tsx";
import { IssueRoute } from "./pages/IssuePage.tsx";
import { NotFoundPage } from "./pages/NotFoundPage.tsx";
import { RunPage } from "./pages/RunPage.tsx";
import { RunsPage } from "./pages/RunsPage.tsx";

export function App() {
  return (
    <OpenQuestionsProvider>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<InboxPage />} />
          <Route path="runs" element={<RunsPage />} />
          <Route path="runs/:id" element={<RunPage />} />
          <Route path="decisions" element={<DecisionsPage />} />
          <Route path="agents" element={<AgentsPage />} />
          <Route path="issues/:key" element={<IssueRoute />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
    </OpenQuestionsProvider>
  );
}
