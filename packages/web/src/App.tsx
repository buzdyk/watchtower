import { Navigate, Route, Routes, useLocation } from "react-router";
import { Layout } from "./components/Layout.tsx";
import { IssueTitlesProvider } from "./issueTitles.tsx";
import { OpenAsksProvider } from "./openAsks.tsx";
import { OpenChatsProvider } from "./openChats.tsx";
import { OpenQuestionsProvider } from "./openQuestions.tsx";
import { OpenSightingsProvider } from "./openSightings.tsx";
import { OpenWatchesProvider } from "./openWatches.tsx";
import { RunnersProvider } from "./runners.tsx";
import { AsksPage } from "./pages/Asks.tsx";
import { BundleDiffRoute } from "./pages/BundleDiff.tsx";
import { BundleEditRoute } from "./pages/BundleEdit.tsx";
import { BundleRedirect, BundlesPage } from "./pages/Bundles.tsx";
import { BundleVersionRoute } from "./pages/BundleVersion.tsx";
import { DashboardPage } from "./pages/DashboardPage.tsx";
import { ExtractionsPage } from "./pages/Extractions.tsx";
import { EventsPage, QuestionsPage, RoutingPage } from "./pages/InboxPage.tsx";
import { ChatPage } from "./pages/ChatPage.tsx";
import { ChatsPage } from "./pages/ChatsPage.tsx";
import { IssueRoute } from "./pages/IssuePage.tsx";
import { MetricsPage } from "./pages/MetricsPage.tsx";
import { NotFoundPage } from "./pages/NotFoundPage.tsx";
import { OpsPage } from "./pages/OpsPage.tsx";
import { ProcessPage } from "./pages/ProcessPage.tsx";
import { SettingsRoute, SettingsVersionRoute } from "./pages/Settings.tsx";
import { TeamTokensPage } from "./pages/TeamTokens.tsx";
import { RunRedirect, WatchPage } from "./pages/WatchPage.tsx";
import { DonePage, StagePage } from "./pages/WatchesPage.tsx";
import { UnfiledExtractionsProvider } from "./unfiledExtractions.tsx";

export function App() {
  return (
    <RunnersProvider>
      <OpenQuestionsProvider>
        <OpenSightingsProvider>
          <UnfiledExtractionsProvider>
            <OpenAsksProvider>
              <OpenWatchesProvider>
                <OpenChatsProvider>
                  <IssueTitlesProvider>
                    <Routes>
                      <Route element={<Layout />}>
                        <Route index element={<DashboardPage />} />
                        <Route path="inbox/routing" element={<RoutingPage />} />
                        <Route path="inbox/questions" element={<QuestionsPage />} />
                        <Route path="inbox/extractions" element={<ExtractionsPage />} />
                        <Route path="inbox/asks" element={<AsksPage />} />
                        <Route path="events" element={<EventsPage />} />
                        <Route path="inbox/events" element={<Navigate to="/events" replace />} />
                        <Route path="process" element={<ProcessPage />} />
                        <Route path="ops" element={<OpsPage />} />
                        <Route path="metrics" element={<MetricsPage />} />
                        <Route path="settings" element={<Navigate to="/settings/WT" replace />} />
                        {/* The bundles are a tab of the settings. A static segment wins over :team. */}
                        <Route path="settings/bundles" element={<BundlesPage />} />
                        <Route path="settings/bundles/:name" element={<BundleRedirect />} />
                        <Route path="settings/bundles/:name/versions/:number" element={<BundleVersionRoute />} />
                        <Route path="settings/bundles/:name/edit" element={<BundleEditRoute />} />
                        <Route path="settings/bundles/:name/diff" element={<BundleDiffRoute />} />
                        <Route path="settings/tokens" element={<TeamTokensPage />} />
                        {/* Old links, as in the ADRs (/bundles/wt), go to the same page under the settings. */}
                        <Route path="bundles/*" element={<UnderSettings />} />
                        <Route path="settings/:team" element={<SettingsRoute />} />
                        <Route path="settings/:team/versions/:number" element={<SettingsVersionRoute />} />
                        <Route path="watches" element={<Navigate to="/watches/scoping" replace />} />
                        <Route path="watches/scoping" element={<StagePage key="scoping" stage="scoping" />} />
                        <Route path="watches/dev" element={<StagePage key="dev" stage="dev" />} />
                        <Route path="watches/handoff" element={<StagePage key="handoff" stage="handoff" />} />
                        <Route path="watches/chats" element={<Navigate to="/chats" replace />} />
                        <Route path="chats" element={<ChatsPage />} />
                        <Route path="chats/:id" element={<ChatPage />} />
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
                  </IssueTitlesProvider>
                </OpenChatsProvider>
              </OpenWatchesProvider>
            </OpenAsksProvider>
          </UnfiledExtractionsProvider>
        </OpenSightingsProvider>
      </OpenQuestionsProvider>
    </RunnersProvider>
  );
}

function UnderSettings() {
  const { pathname, search } = useLocation();
  return <Navigate to={`/settings${pathname}${search}`} replace />;
}
