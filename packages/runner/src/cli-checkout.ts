import { fileURLToPath } from "node:url";

// The root of the checkout of this cli. WATCHTOWER_REPO can be a different repo.
export function cliCheckout(): string {
  return fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
}
