import { Navigate, Route, Routes } from "react-router";
import { Layout } from "./components/Layout.tsx";
import { OpenQuestionsProvider } from "./openQuestions.tsx";
import { InboxPage } from "./pages/InboxPage.tsx";
import { IssueRoute } from "./pages/IssuePage.tsx";
import { NotFoundPage } from "./pages/NotFoundPage.tsx";
import { RunRedirect, WatchPage } from "./pages/WatchPage.tsx";
import { DonePage, InProgressPage } from "./pages/WatchesPage.tsx";

export function App() {
  return (
    <OpenQuestionsProvider>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<InboxPage />} />
          <Route path="watches" element={<InProgressPage />} />
          <Route path="watches/done" element={<DonePage />} />
          <Route path="watches/:id" element={<WatchPage />} />
          {/* A run shows only on the page of its watch. Old links go to the watches. */}
          <Route path="runs" element={<Navigate to="/watches" replace />} />
          <Route path="runs/:id" element={<RunRedirect />} />
          <Route path="decisions" element={<Navigate to="/watches" replace />} />
          <Route path="agents" element={<Navigate to="/watches" replace />} />
          <Route path="issues/:key" element={<IssueRoute />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
    </OpenQuestionsProvider>
  );
}
