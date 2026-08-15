import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import os from "node:os";
import { rmSync } from "node:fs";

// Category H (part 3): createContext()'s session-validity check
// (`new Date(session.expiresAt) > new Date()`), exercised for real - not reproduced by
// hand in the test - by pointing the app's real db singleton (src/db/index.ts) at an
// isolated file via the DB_FILE env var it already supports, and mocking next/headers to
// hand back a chosen cookie. This is the one seam the app already exposes for this
// (DB_FILE); nothing in src/ was changed to make this possible.

const dbFile = path.join(os.tmpdir(), `flexfit-session-test-${randomBytes(6).toString("hex")}.db`);

let currentCookieToken: string | undefined;

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      currentCookieToken ? { name, value: currentCookieToken } : undefined,
    set: () => {},
    delete: () => {},
  }),
}));

describe("createContext() session resolution", () => {
  let createContext: typeof import("@/server/trpc").createContext;
  let db: typeof import("@/db").db;
  let schema: typeof import("@/db/schema");
  let userId: number;

  beforeAll(async () => {
    process.env.DB_FILE = `file:${dbFile}`;

    schema = await import("@/db/schema");
    ({ db } = await import("@/db"));
    ({ createContext } = await import("@/server/trpc"));

    const require = createRequire(import.meta.url);
    const { pushSQLiteSchema } = require("drizzle-kit/api") as {
      pushSQLiteSchema: (
        imports: Record<string, unknown>,
        drizzleInstance: typeof db,
      ) => Promise<{ apply: () => Promise<void> }>;
    };
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      const { apply } = await pushSQLiteSchema(schema, db);
      await apply();
    } finally {
      process.stdout.write = originalWrite;
    }

    const [user] = await db
      .insert(schema.users)
      .values({
        email: "session-test@example.com",
        passwordHash: "irrelevant-for-this-test",
        name: "Session Test",
        role: "member",
      })
      .returning();
    userId = user.id;
  });

  afterAll(() => {
    delete process.env.DB_FILE;
    // best-effort cleanup of the temp db file this suite created outside the repo
    try {
      rmSync(dbFile, { force: true });
    } catch {
      // ignore - harmless if the OS still holds a handle open
    }
  });

  it("resolves ctx.user when the cookie's session token has not yet expired", async () => {
    const token = "valid-token";
    await db.insert(schema.sessions).values({
      userId,
      token,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    currentCookieToken = token;
    const ctx = await createContext();

    expect(ctx.user?.id).toBe(userId);
    expect(ctx.token).toBe(token);
  });

  it("resolves ctx.user to null when the session token has already expired", async () => {
    const token = "expired-token";
    await db.insert(schema.sessions).values({
      userId,
      token,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    currentCookieToken = token;
    const ctx = await createContext();

    expect(ctx.user).toBeNull();
  });

  it("resolves ctx.user to null when there is no session cookie at all", async () => {
    currentCookieToken = undefined;
    const ctx = await createContext();

    expect(ctx.user).toBeNull();
    expect(ctx.token).toBeUndefined();
  });

  it("resolves ctx.user to null for a cookie token that doesn't match any session", async () => {
    currentCookieToken = "no-such-token";
    const ctx = await createContext();

    expect(ctx.user).toBeNull();
  });
});
