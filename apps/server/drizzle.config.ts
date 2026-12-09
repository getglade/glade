// drizzle-kit: `pnpm db:generate` writes a migration from src/store/schema.ts; the store applies
// migrations itself when it opens (Store.open), so there's no separate migrate step.
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/store/schema.ts",
  out: "./migrations",
});
