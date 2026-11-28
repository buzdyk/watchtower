import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { createBundleWriter, createClient, createSettingsWriter, createTeamWriter, createTokenWriter, isRunnerState } from "@watchtower/contract";
import { App } from "./App.tsx";
import { ChangesProvider, pageChanges } from "./changes.tsx";
import { ClientProvider } from "./client.tsx";
// The fonts come from npm: Vite bundles their woff2 files, so no request goes to a third party.
// The italic faces are separate files: without them, the browser slants the upright face for <em>.
import "@fontsource-variable/inter";
import "@fontsource-variable/inter/wght-italic.css";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/jetbrains-mono/wght-italic.css";
import "./styles.css";

const api = createClient({ baseUrl: "/_api" });
// The web app is the only place that writes a bundle or the settings of a team, makes and revokes a team token, or deletes
// a team, so its client joins their reads and their writes.
const client = {
  ...api,
  runners: { list: async () => (await api.runner.list()).filter(isRunnerState), endDrain: api.runner.endDrain, stopDrain: api.runner.stopDrain },
  teamHealth: api.teams.health,
  bundles: { ...api.bundles, ...createBundleWriter({ baseUrl: "/_api" }) },
  settings: {
    current: api.teams.settings,
    versions: api.teams.settingsVersions,
    version: api.teams.settingsVersion,
    write: createSettingsWriter({ baseUrl: "/_api" }).write,
  },
  teamTokens: { ...api.teamTokens, ...createTokenWriter({ baseUrl: "/_api" }) },
  teams: { ...api.teams, ...createTeamWriter({ baseUrl: "/_api" }) },
};
// The views load again on the changes of the store, from one stream for all the tabs.
const changes = pageChanges();
const root = document.getElementById("root");
if (!root) throw new Error("missing #root");

createRoot(root).render(
  <StrictMode>
    <ClientProvider client={client}>
      <ChangesProvider source={changes}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </ChangesProvider>
    </ClientProvider>
  </StrictMode>,
);
