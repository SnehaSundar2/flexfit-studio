import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { createRequire } from "node:module";
import * as schema from "@/db/schema";

// drizzle-kit's ESM build (api.mjs) ships a broken dynamic `require("fs")`
// shim in the installed version (0.30.6) - it throws even in plain Node,
// outside Vitest entirely. The CJS build (api.js) does not have this bug,
// so we force that resolution path via createRequire instead of a static
// `import ... from "drizzle-kit/api"`.
const require = createRequire(import.meta.url);
const { pushSQLiteSchema } = require("drizzle-kit/api") as {
  pushSQLiteSchema: (
    imports: Record<string, unknown>,
    drizzleInstance: ReturnType<typeof drizzle>,
  ) => Promise<{ apply: () => Promise<void> }>;
};

export type TestDb = ReturnType<typeof drizzle<typeof schema>>;

/**
 * Creates a brand new, fully isolated SQLite database (in-memory, via
 * libsql) and applies the *real* application schema (src/db/schema.ts) to
 * it using the same push mechanism `pnpm db:push` uses - so the test schema
 * can never drift from the production schema.
 *
 * Every call returns an independent database. Nothing here touches the
 * developer's flexfit.db, and no environment variable / singleton state is
 * shared between test files.
 */
export async function createTestDb(): Promise<TestDb> {
  const client = createClient({ url: ":memory:" });
  const db = drizzle(client, { schema });

  // drizzle-kit's push helper logs CLI-style spinner/progress lines
  // ("Pulling schema from database...") straight to stdout on every call.
  // Silence it locally so `pnpm test` output stays readable across dozens
  // of test files that each provision their own database.
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const { apply } = await pushSQLiteSchema(schema, db);
    await apply();
  } finally {
    process.stdout.write = originalWrite;
  }

  return db;
}
