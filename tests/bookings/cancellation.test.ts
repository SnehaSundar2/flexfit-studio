import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as schema from "@/db/schema";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "../helpers/test-db";
import { callerAs } from "../helpers/caller";
import { makeUser, makePlan, makeMembership, makeClass } from "../helpers/fixtures";
import { FIXED_NOW, hoursFromFixedNow } from "../helpers/time";
import { FREE_CANCELLATION_HOURS } from "@/server/routers/bookings";

// Category B: PERSONAL CANCELLATION - characterizes src/server/routers/bookings.ts `cancel`,
// including its waitlist-promotion side effect.

describe("bookings.cancel", () => {
  let db: TestDb;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function bookedMember(startsAt: string, creditCost = 1) {
    const cls = await makeClass(db, { startsAt, creditCost, capacity: 5 });
    const user = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, { userId: user.id, planId: plan.id, creditsRemaining: 10 });
    const booking = await callerAs(db, user).bookings.book({ classId: cls.id });
    return { cls, user, booking };
  }

  it(`cancelling >= ${FREE_CANCELLATION_HOURS}h before class start refunds the credit`, async () => {
    const { user, booking } = await bookedMember(
      hoursFromFixedNow(FREE_CANCELLATION_HOURS),
      2,
    );

    const result = await callerAs(db, user).bookings.cancel({ bookingId: booking.id });

    expect(result).toEqual({ ok: true, refunded: true });
    const profile = await callerAs(db, user).members.profile();
    expect(profile.membership?.creditsRemaining).toBe(10);
  });

  it(`cancelling < ${FREE_CANCELLATION_HOURS}h before class start does not refund`, async () => {
    const { user, booking } = await bookedMember(
      hoursFromFixedNow(FREE_CANCELLATION_HOURS - 0.01),
      2,
    );

    const result = await callerAs(db, user).bookings.cancel({ bookingId: booking.id });

    expect(result).toEqual({ ok: true, refunded: false });
    const profile = await callerAs(db, user).members.profile();
    expect(profile.membership?.creditsRemaining).toBe(8);
  });

  it("cancelling a waitlisted booking never refunds (no credit was ever charged)", async () => {
    const cls = await makeClass(db, {
      capacity: 1,
      creditCost: 5,
      startsAt: hoursFromFixedNow(48),
    });

    const filler = await makeUser(db);
    const fillerPlan = await makePlan(db);
    await makeMembership(db, { userId: filler.id, planId: fillerPlan.id, creditsRemaining: 10 });
    await callerAs(db, filler).bookings.book({ classId: cls.id });

    const latecomer = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, { userId: latecomer.id, planId: plan.id, creditsRemaining: 10 });
    const waitlisted = await callerAs(db, latecomer).bookings.book({ classId: cls.id });
    expect(waitlisted.status).toBe("waitlisted");

    const result = await callerAs(db, latecomer).bookings.cancel({
      bookingId: waitlisted.id,
    });

    expect(result).toEqual({ ok: true, refunded: false });
    const profile = await callerAs(db, latecomer).members.profile();
    expect(profile.membership?.creditsRemaining).toBe(10);
  });

  it("cancelling a booked spot promotes the earliest-queued waitlisted member and charges them", async () => {
    const cls = await makeClass(db, {
      capacity: 1,
      creditCost: 3,
      startsAt: hoursFromFixedNow(48),
    });

    const holder = await makeUser(db);
    const holderPlan = await makePlan(db);
    await makeMembership(db, { userId: holder.id, planId: holderPlan.id, creditsRemaining: 10 });
    const holderBooking = await callerAs(db, holder).bookings.book({ classId: cls.id });

    const first = await makeUser(db);
    const firstPlan = await makePlan(db);
    await makeMembership(db, { userId: first.id, planId: firstPlan.id, creditsRemaining: 10 });
    const firstWaitlisted = await callerAs(db, first).bookings.book({ classId: cls.id });

    const second = await makeUser(db);
    const secondPlan = await makePlan(db);
    await makeMembership(db, { userId: second.id, planId: secondPlan.id, creditsRemaining: 10 });
    await callerAs(db, second).bookings.book({ classId: cls.id });

    await callerAs(db, holder).bookings.cancel({ bookingId: holderBooking.id });

    // the earliest-queued (first) waitlisted member is promoted, not second
    const promoted = await db
      .select()
      .from(schema.bookings)
      .where(eq(schema.bookings.id, firstWaitlisted.id))
      .get();
    expect(promoted?.status).toBe("booked");
    expect(promoted?.creditsUsed).toBe(3);

    const secondRow = await db
      .select()
      .from(schema.bookings)
      .where(eq(schema.bookings.id, holderBooking.id))
      .get();
    expect(secondRow?.status).toBe("cancelled");

    const firstProfile = await callerAs(db, first).members.profile();
    expect(firstProfile.membership?.creditsRemaining).toBe(7); // 10 - 3
  });

  it("promotion floors the promoted member's credits at zero rather than going negative", async () => {
    const cls = await makeClass(db, {
      capacity: 1,
      creditCost: 5,
      startsAt: hoursFromFixedNow(48),
    });

    const holder = await makeUser(db);
    const holderPlan = await makePlan(db);
    await makeMembership(db, { userId: holder.id, planId: holderPlan.id, creditsRemaining: 10 });
    const holderBooking = await callerAs(db, holder).bookings.book({ classId: cls.id });

    const latecomer = await makeUser(db);
    const plan = await makePlan(db);
    const membership = await makeMembership(db, {
      userId: latecomer.id,
      planId: plan.id,
      creditsRemaining: 5, // enough to join the waitlist ...
    });
    await callerAs(db, latecomer).bookings.book({ classId: cls.id });

    // ... but by promotion time their balance has since dropped below the
    // class's credit cost (e.g. they spent it on another booking meanwhile).
    await db
      .update(schema.memberships)
      .set({ creditsRemaining: 1 })
      .where(eq(schema.memberships.id, membership.id));

    await callerAs(db, holder).bookings.cancel({ bookingId: holderBooking.id });

    const latecomerProfile = await callerAs(db, latecomer).members.profile();
    expect(latecomerProfile.membership?.creditsRemaining).toBe(0);
  });
});
