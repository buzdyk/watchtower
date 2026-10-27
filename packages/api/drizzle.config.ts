import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  // A new migration gets the time it was generated as its prefix, so two branches do not both write
  // the next number.
  migrations: { prefix: "timestamp" },
});
