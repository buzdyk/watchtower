import type { ProxyOptions } from "vite";

// The proxy of /_api to the api. It adds the token server-side, so the token never reaches the browser
// bundle. The browser also reaches GET /events through it: EventSource cannot send a header. The proxy
// passes a response as it comes, so each event of the stream reaches the browser at once. The proxy matches
// by prefix, and the lowercase team key is the first path segment of the app: a key starts with a-z, so no
// page of a team starts with /_api.
export function apiProxy({ target, token }: { target: string; token?: string }): Record<string, ProxyOptions> {
  return {
    "/_api": {
      target,
      changeOrigin: true,
      rewrite: (path: string) => path.replace(/^\/_api/, "") || "/",
      headers: token ? { authorization: `Bearer ${token}` } : {},
    },
  };
}
