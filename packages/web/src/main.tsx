import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { createBundleWriter, createClient } from "@watchtower/contract";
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

const api = createClient({ baseUrl: "/api" });
// The web app is the only place that writes a bundle, so its client joins the reads and the writes of the bundles.
const client = {
  ...api,
  runners: { list: api.runner.list },
  bundles: { ...api.bundles, ...createBundleWriter({ baseUrl: "/api" }) },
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
