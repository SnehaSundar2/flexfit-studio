import { appRouter } from "@/server/routers/_app";
import type { User } from "@/db/schema";
import type { TestDb } from "./test-db";

/**
 * Builds a tRPC caller against the real appRouter, bypassing HTTP and
 * `createContext()` entirely (createContext reads a session cookie via
 * `next/headers`, which only works inside a real Next.js request). Passing
 * the context directly is the standard tRPC v11 testing pattern
 * (`router.createCaller(ctx)`) and exercises the exact same router/procedure
 * code the app uses in production - no business logic is mocked.
 */
export function callerAs(db: TestDb, user: User | null, token?: string) {
  return appRouter.createCaller({ db: db as never, user, token });
}
