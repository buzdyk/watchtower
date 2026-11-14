import { fileURLToPath } from "node:url";

// The env that names the checkout of the devcontainer when the cli runs from the runner package (ADR 0033, Runner
// package): /workspace. The bin of the package sets it.
export const WORKSPACE_ENV = "WATCHTOWER_WORKSPACE";

// The root of the checkout of this cli: WATCHTOWER_WORKSPACE, else the checkout that holds this file. The runner and
// the supervisor keep .data/ and read watchtower.yaml there. WATCHTOWER_REPO can be a different repo.
export function cliCheckout(env: NodeJS.ProcessEnv = process.env): string {
  return (env[WORKSPACE_ENV] || fileURLToPath(new URL("../../../", import.meta.url))).replace(/\/$/, "");
}
