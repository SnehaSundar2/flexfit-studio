import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as schema from "@/db/schema";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "../helpers/test-db";
import { callerAs } from "../helpers/caller";
import { makeUser } from "../helpers/fixtures";
import { FIXED_NOW } from "../helpers/time";
import { SESSION_COOKIE } from "@/server/trpc";

// Category H (part 2): login/logout/session behavior via authRouter, called directly
// (bypassing HTTP and createContext()). `auth.login`/`auth.logout` call `cookies()` from
// `next/headers` directly, which only works inside a real Next.js request - so this is
// the one router in the app that needs a mocked platform binding to test at all. This
// mocks next/headers only (a platform API), not any application/business logic.

const cookieCalls: { set: unknown[]; delete: unknown[] } = { set: [], delete: [] };

vi.mock("next/headers", () => ({
  cookies: async () => ({
    set: (...args: unknown[]) => {
      cookieCalls.set.push(args);
    },
    delete: (...args: unknown[]) => {
      cookieCalls.delete.push(args);
    },
    get: () => undefined,
  }),
}));

describe("auth.login / auth.logout", () => {
  let db: TestDb;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
    cookieCalls.set = [];
    cookieCalls.delete = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("login: succeeds with correct credentials, creates a 30-day session, and sets the session cookie", async () => {
    const user = await makeUser(db, { password: "correct123" });

    const result = await callerAs(db, null).auth.login({
      email: user.email,
      password: "correct123",
    });

    expect(result).toEqual({ id: user.id, name: user.name, role: "member" });

    const sessions = await db
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.userId, user.id));
    expect(sessions).toHaveLength(1);
    const expectedExpiry = new Date(FIXED_NOW);
    expectedExpiry.setDate(expectedExpiry.getDate() + 30);
    expect(sessions[0].expiresAt).toBe(expectedExpiry.toISOString());

    expect(cookieCalls.set).toHaveLength(1);
    const [name, token, opts] = cookieCalls.set[0] as [string, string, Record<string, unknown>];
    expect(name).toBe(SESSION_COOKIE);
    expect(token).toBe(sessions[0].token);
    expect(opts).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/" });
  });

  it("login: email is matched case-insensitively", async () => {
    const user = await makeUser(db, {
      email: "someone@example.com",
      password: "correct123",
    });

    const result = await callerAs(db, null).auth.login({
      email: "SomeOne@Example.com",
      password: "correct123",
    });

    expect(result.id).toBe(user.id);
  });

  it(
    "login: a leading/trailing-whitespace email is rejected by input validation before the " +
      "handler's own .trim() ever runs - the trim() is effectively unreachable via this API " +
      "(zod's z.string().email() rejects padded strings first)",
    async () => {
      const user = await makeUser(db, {
        email: "someone@example.com",
        password: "correct123",
      });

      await expect(
        callerAs(db, null).auth.login({
          email: "  someone@example.com  ",
          password: "correct123",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      // sanity check: the same account logs in fine without the padding
      const result = await callerAs(db, null).auth.login({
        email: user.email,
        password: "correct123",
      });
      expect(result.id).toBe(user.id);
    },
  );

  it("login: rejects an incorrect password with UNAUTHORIZED and does not create a session", async () => {
    const user = await makeUser(db, { password: "correct123" });

    await expect(
      callerAs(db, null).auth.login({ email: user.email, password: "wrong" }),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      message: "Email or password is incorrect.",
    });

    const sessions = await db
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.userId, user.id));
    expect(sessions).toHaveLength(0);
  });

  it("login: rejects an unknown email with the same UNAUTHORIZED message (does not reveal which field was wrong)", async () => {
    await expect(
      callerAs(db, null).auth.login({
        email: "nobody@example.com",
        password: "whatever",
      }),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      message: "Email or password is incorrect.",
    });
  });

  it("login: rejects a deactivated account with FORBIDDEN, even with the correct password", async () => {
    const user = await makeUser(db, { password: "correct123", active: false });

    await expect(
      callerAs(db, null).auth.login({ email: user.email, password: "correct123" }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "This account has been deactivated.",
    });
  });

  it("logout: deletes the session row matching the caller's token and clears the cookie", async () => {
    const user = await makeUser(db);
    const [session] = await db
      .insert(schema.sessions)
      .values({
        userId: user.id,
        token: "a-real-session-token",
        expiresAt: new Date(FIXED_NOW.getTime() + 1000).toISOString(),
      })
      .returning();

    await callerAs(db, user, session.token).auth.logout();

    const remaining = await db
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.token, session.token));
    expect(remaining).toHaveLength(0);
    expect(cookieCalls.delete).toHaveLength(1);
    expect(cookieCalls.delete[0]).toEqual([SESSION_COOKIE]);
  });

  it("auth.me currently returns the full user row, including passwordHash (known, undesirable, preserved as-is)", async () => {
    const user = await makeUser(db, { password: "correct123" });
    // createContext() fetches ctx.user via `db.select({ session, user: users })`, i.e. the
    // full users row (see src/server/trpc.ts). Reproduce that shape here rather than
    // trusting the fixture's own return value, then confirm auth.me passes it through as-is.
    const fullRow = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, user.id))
      .get();

    const me = await callerAs(db, fullRow!).auth.me();
    expect(me).not.toBeNull();
    expect((me as typeof user).passwordHash).toBe(user.passwordHash);
  });

  it("members.profile, by contrast, does NOT leak passwordHash - it explicitly selects a safe field subset", async () => {
    const user = await makeUser(db, { password: "correct123" });

    const profile = await callerAs(db, user).members.profile();
    expect(profile).not.toHaveProperty("passwordHash");
    expect(profile).toMatchObject({ id: user.id, name: user.name, email: user.email });
  });
});
