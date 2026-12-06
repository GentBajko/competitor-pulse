import { defineConfig } from 'drizzle-kit';

// `drizzle-kit generate` only reads the schema; it never connects to the database.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
});
