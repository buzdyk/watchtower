import { Navigate, Route, Routes } from "react-router";
import { Layout } from "./components/Layout.tsx";
import { OpenQuestionsProvider } from "./openQuestions.tsx";
import { InboxPage } from "./pages/InboxPage.tsx";
import { IssueRoute } from "./pages/IssuePage.tsx";
import { NotFoundPage } from "./pages/NotFoundPage.tsx";
import { RunsPage } from "./pages/RunsPage.tsx";
import { RunRedirect, WatchPage } from "./pages/WatchPage.tsx";

export function App() {
  return (
    <OpenQuestionsProvider>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<InboxPage />} />
          <Route path="runs" element={<RunsPage />} />
          <Route path="watches/:id" element={<WatchPage />} />
          {/* The chat of a run is on the page of its watch. */}
          <Route path="runs/:id" element={<RunRedirect />} />
          {/* The runs page shows the decisions and the agents of each run. Old links go there. */}
          <Route path="decisions" element={<Navigate to="/runs" replace />} />
          <Route path="agents" element={<Navigate to="/runs" replace />} />
          <Route path="issues/:key" element={<IssueRoute />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
    </OpenQuestionsProvider>
  );
}
