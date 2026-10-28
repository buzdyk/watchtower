import type { ProxyOptions } from "vite";

// The proxy of /api to the api. It adds the token server-side, so the token never reaches the browser
// bundle. The browser also reaches GET /events through it: EventSource cannot send a header. The proxy
// passes a response as it comes, so each event of the stream reaches the browser at once.
export function apiProxy({ target, token }: { target: string; token?: string }): Record<string, ProxyOptions> {
  return {
    "/api": {
      target,
      changeOrigin: true,
      rewrite: (path: string) => path.replace(/^\/api/, "") || "/",
      headers: token ? { authorization: `Bearer ${token}` } : {},
    },
  };
}
