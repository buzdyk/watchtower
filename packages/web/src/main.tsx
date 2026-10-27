import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { createClient } from "@watchtower/contract";
import { App } from "./App.tsx";
import { ChangesProvider, eventSourceChanges } from "./changes.tsx";
import { ClientProvider } from "./client.tsx";
import "./styles.css";

const client = createClient({ baseUrl: "/api" });
// The views load again on the changes of the store, from one stream for the page.
const changes = eventSourceChanges("/api/events");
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
