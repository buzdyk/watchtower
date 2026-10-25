import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  // A new migration gets the time it was generated as its prefix, so two branches do not both write
  // the next number. The files from 0000 to 0014 keep their numbers.
  migrations: { prefix: "timestamp" },
});
