import { z } from "zod";

// The helpers that more than one area uses and that the package does not export: the barrel schemas.ts does
// not re-export this file.

// Only http and https, so the web app does not link a javascript: or data: URL.
export const HttpUrl = z.url({ protocol: /^https?$/, error: "an http or https URL" });
