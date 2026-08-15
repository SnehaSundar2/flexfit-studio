import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as schema from "@/db/schema";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "../helpers/test-db";
import { callerAs } from "../helpers/caller";
import { makeUser, makePlan, makeMembership, makeClass } from "../helpers/fixtures";
import { FIXED_NOW, hoursFromFixedNow } from "../helpers/time";
import { FREE_RESCHEDULE_HOURS } from "@/server/routers/reschedules";

// Category C: RESCHEDULING - characterizes src/server/routers/reschedules.ts `reschedule`.

describe("reschedules.reschedule", () => {
  let db: TestDb;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function memberWithBooking(startsAt: string, opts: { creditCost?: number; className?: string } = {}) {
    const cls = await makeClass(db, {
      name: opts.className ?? "Sunrise Yoga",
      startsAt,
      creditCost: opts.creditCost ?? 2,
      capacity: 5,
    });
    const user = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, { userId: user.id, planId: plan.id, creditsRemaining: 10 });
    const booking = await callerAs(db, user).bookings.book({ classId: cls.id });
    return { cls, user, booking };
  }

  it(`succeeds >= ${FREE_RESCHEDULE_HOURS}h before the original class, cancels the old booking and creates a new one`, async () => {
    const { cls, user, booking } = await memberWithBooking(
      hoursFromFixedNow(FREE_RESCHEDULE_HOURS),
      { creditCost: 2 },
    );
    const target = await makeClass(db, {
      name: cls.name,
      startsAt: hoursFromFixedNow(72),
      capacity: 5,
    });

    const result = await callerAs(db, user).reschedules.reschedule({
      fromBookingId: booking.id,
      toClassId: target.id,
    });

    expect(result.ok).toBe(true);
    expect(result.newStatus).toBe("booked");
    expect(result.newBooking.classId).toBe(target.id);

    const original = await db
      .select()
      .from(schema.bookings)
      .where(eq(schema.bookings.id, booking.id))
      .get();
    expect(original?.status).toBe("cancelled");
    expect(original?.cancelledAt).not.toBeNull();

    const created = await db
      .select()
      .from(schema.bookings)
      .where(eq(schema.bookings.id, result.newBooking.id))
      .get();
    expect(created?.status).toBe("booked");
    expect(created?.userId).toBe(user.id);
  });

  it("preserves creditsUsed from the original booking - no new charge, no refund", async () => {
    const { cls, user, booking } = await memberWithBooking(
      hoursFromFixedNow(FREE_RESCHEDULE_HOURS + 10),
      { creditCost: 3 },
    );
    const target = await makeClass(db, { name: cls.name, startsAt: hoursFromFixedNow(72) });

    const result = await callerAs(db, user).reschedules.reschedule({
      fromBookingId: booking.id,
      toClassId: target.id,
    });

    expect(result.newBooking.creditsUsed).toBe(3);
    const profile = await callerAs(db, user).members.profile();
    expect(profile.membership?.creditsRemaining).toBe(7); // charged once at original booking time only
  });

  it(`rejects with BAD_REQUEST when < ${FREE_RESCHEDULE_HOURS}h before the original class`, async () => {
    const { cls, user, booking } = await memberWithBooking(
      hoursFromFixedNow(FREE_RESCHEDULE_HOURS - 0.01),
    );
    const target = await makeClass(db, { name: cls.name, startsAt: hoursFromFixedNow(72) });

    await expect(
      callerAs(db, user).reschedules.reschedule({
        fromBookingId: booking.id,
        toClassId: target.id,
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: `You can only reschedule up to ${FREE_RESCHEDULE_HOURS} hours before the class starts.`,
    });
  });

  it("rejects rescheduling to a class with a different name", async () => {
    const { user, booking } = await memberWithBooking(hoursFromFixedNow(48), {
      className: "Sunrise Yoga",
    });
    const target = await makeClass(db, {
      name: "HIIT Circuit",
      startsAt: hoursFromFixedNow(72),
    });

    await expect(
      callerAs(db, user).reschedules.reschedule({
        fromBookingId: booking.id,
        toClassId: target.id,
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "You can only reschedule to a class with the same name.",
    });
  });

  it(
    "does NOT promote the original class's waitlist when the vacated spot was booked " +
      "(known, intentional current behavior - differs from bookings.cancel)",
    async () => {
      const original = await makeClass(db, {
        name: "Sunrise Yoga",
        capacity: 1,
        startsAt: hoursFromFixedNow(48),
      });

      const holder = await makeUser(db);
      const holderPlan = await makePlan(db);
      await makeMembership(db, { userId: holder.id, planId: holderPlan.id, creditsRemaining: 10 });
      const holderBooking = await callerAs(db, holder).bookings.book({ classId: original.id });

      const waiting = await makeUser(db);
      const waitingPlan = await makePlan(db);
      await makeMembership(db, { userId: waiting.id, planId: waitingPlan.id, creditsRemaining: 10 });
      const waitlisted = await callerAs(db, waiting).bookings.book({ classId: original.id });
      expect(waitlisted.status).toBe("waitlisted");

      const target = await makeClass(db, {
        name: "Sunrise Yoga",
        startsAt: hoursFromFixedNow(72),
        capacity: 5,
      });

      await callerAs(db, holder).reschedules.reschedule({
        fromBookingId: holderBooking.id,
        toClassId: target.id,
      });

      const stillWaitlisted = await db
        .select()
        .from(schema.bookings)
        .where(eq(schema.bookings.id, waitlisted.id))
        .get();
      expect(stillWaitlisted?.status).toBe("waitlisted");
    },
  );

  it("records a reschedules history row", async () => {
    const { cls, user, booking } = await memberWithBooking(hoursFromFixedNow(48));
    const target = await makeClass(db, { name: cls.name, startsAt: hoursFromFixedNow(72) });

    const result = await callerAs(db, user).reschedules.reschedule({
      fromBookingId: booking.id,
      toClassId: target.id,
    });

    const history = await callerAs(db, user).reschedules.history();
    expect(history).toHaveLength(1);
    expect(history[0].fromClassName).toBe(cls.name);
    expect(result.newBooking.classId).toBe(target.id);
  });
});
