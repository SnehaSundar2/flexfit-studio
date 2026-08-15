import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as schema from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/test-db";
import { callerAs } from "../helpers/caller";
import { makeUser, makePlan, makeMembership, makeClass } from "../helpers/fixtures";
import { FIXED_NOW, hoursFromFixedNow } from "../helpers/time";

// Phase 2B, Objective 2A: bookings.waitlisted - characterizes src/server/routers/bookings.ts
// `waitlisted`, which was not covered by any Phase 1 category.

describe("bookings.waitlisted", () => {
  let db: TestDb;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function memberWithMembership() {
    const user = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, { userId: user.id, planId: plan.id, creditsRemaining: 10 });
    return user;
  }

  /** Inserts a waitlisted booking directly, with an explicit bookedAt, bypassing the
   * router - needed because bookedAt is a DB-generated CURRENT_TIMESTAMP (second
   * granularity) that the router gives no way to control, and queue-position tests need
   * deterministic, distinct orderings rather than relying on real wall-clock timing. */
  async function insertWaitlisted(params: { userId: number; classId: number; bookedAt: string }) {
    return db
      .insert(schema.bookings)
      .values({
        classId: params.classId,
        userId: params.userId,
        status: "waitlisted",
        creditsUsed: 0,
        bookedAt: params.bookedAt,
      })
      .returning()
      .get();
  }

  it("requires authentication", async () => {
    await expect(callerAs(db, null).bookings.waitlisted()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });

  it("returns an empty list when the member has no waitlisted bookings at all", async () => {
    const user = await memberWithMembership();
    const result = await callerAs(db, user).bookings.waitlisted();
    expect(result).toEqual([]);
  });

  it("does not return the member's bookings that are booked/cancelled/attended - only 'waitlisted'", async () => {
    const user = await memberWithMembership();
    const cls = await makeClass(db, { capacity: 5 });
    await callerAs(db, user).bookings.book({ classId: cls.id }); // status: booked

    const result = await callerAs(db, user).bookings.waitlisted();
    expect(result).toEqual([]);
  });

  it("computes queue position as 1-indexed rank by bookedAt, among waitlisted bookings for the SAME class only", async () => {
    const cls = await makeClass(db, { startsAt: hoursFromFixedNow(48) });
    const first = await memberWithMembership();
    const second = await memberWithMembership();
    const third = await memberWithMembership();

    await insertWaitlisted({ userId: first.id, classId: cls.id, bookedAt: "2026-08-15 10:00:00" });
    await insertWaitlisted({ userId: second.id, classId: cls.id, bookedAt: "2026-08-15 10:00:05" });
    await insertWaitlisted({ userId: third.id, classId: cls.id, bookedAt: "2026-08-15 10:00:10" });

    const secondResult = await callerAs(db, second).bookings.waitlisted();
    expect(secondResult).toHaveLength(1);
    expect(secondResult[0].position).toBe(2);

    const thirdResult = await callerAs(db, third).bookings.waitlisted();
    expect(thirdResult[0].position).toBe(3);

    const firstResult = await callerAs(db, first).bookings.waitlisted();
    expect(firstResult[0].position).toBe(1);
  });

  it("position is scoped per class - being first on one class's waitlist and third on another's are independent", async () => {
    const classA = await makeClass(db, { name: "Class A", startsAt: hoursFromFixedNow(48) });
    const classB = await makeClass(db, { name: "Class B", startsAt: hoursFromFixedNow(72) });
    const user = await memberWithMembership();
    const others = await Promise.all([memberWithMembership(), memberWithMembership()]);

    // user is first on classA's waitlist...
    await insertWaitlisted({ userId: user.id, classId: classA.id, bookedAt: "2026-08-15 09:00:00" });

    // ...but joined classB's waitlist after two other members already had.
    await insertWaitlisted({
      userId: others[0].id,
      classId: classB.id,
      bookedAt: "2026-08-15 09:00:00",
    });
    await insertWaitlisted({
      userId: others[1].id,
      classId: classB.id,
      bookedAt: "2026-08-15 09:00:05",
    });
    await insertWaitlisted({ userId: user.id, classId: classB.id, bookedAt: "2026-08-15 09:00:10" });

    const result = await callerAs(db, user).bookings.waitlisted();
    const byClass = Object.fromEntries(result.map((r) => [r.className, r.position]));
    expect(byClass["Class A"]).toBe(1);
    expect(byClass["Class B"]).toBe(3);
  });

  it("results are ordered by the class's start time, not by bookedAt or queue position", async () => {
    const later = await makeClass(db, { name: "Later Class", startsAt: hoursFromFixedNow(96) });
    const sooner = await makeClass(db, { name: "Sooner Class", startsAt: hoursFromFixedNow(24) });
    const user = await memberWithMembership();

    // joined the later class's waitlist first, the sooner class's waitlist second
    await insertWaitlisted({ userId: user.id, classId: later.id, bookedAt: "2026-08-15 09:00:00" });
    await insertWaitlisted({ userId: user.id, classId: sooner.id, bookedAt: "2026-08-15 09:05:00" });

    const result = await callerAs(db, user).bookings.waitlisted();
    expect(result.map((r) => r.className)).toEqual(["Sooner Class", "Later Class"]);
  });

  it(
    "known edge case: two waitlisted bookings for the same class with an identical bookedAt " +
      "(second-granularity CURRENT_TIMESTAMP can collide) both compute the same position, " +
      "rather than being tie-broken into sequential ranks",
    async () => {
      const cls = await makeClass(db, { startsAt: hoursFromFixedNow(48) });
      const a = await memberWithMembership();
      const b = await memberWithMembership();

      await insertWaitlisted({ userId: a.id, classId: cls.id, bookedAt: "2026-08-15 10:00:00" });
      await insertWaitlisted({ userId: b.id, classId: cls.id, bookedAt: "2026-08-15 10:00:00" });

      const aResult = await callerAs(db, a).bookings.waitlisted();
      const bResult = await callerAs(db, b).bookings.waitlisted();
      expect(aResult[0].position).toBe(1);
      expect(bResult[0].position).toBe(1);
    },
  );
});
