import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { createClient } from "@watchtower/contract";
import { App } from "./App.tsx";
import { ClientProvider } from "./client.tsx";
import "./styles.css";

const client = createClient({ baseUrl: "/api" });
const root = document.getElementById("root");
if (!root) throw new Error("missing #root");

createRoot(root).render(
  <StrictMode>
    <ClientProvider client={client}>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </ClientProvider>
  </StrictMode>,
);
