import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createTestDb, type TestDb } from "../helpers/test-db";
import { makeUser, makePlan, makeMembership, makeClass } from "../helpers/fixtures";
import { callerAs } from "../helpers/caller";
import { FIXED_NOW, hoursFromFixedNow } from "../helpers/time";
import { resolveRescheduleTarget, FREE_RESCHEDULE_HOURS } from "@/server/services/reschedule";

// Focused unit tests against the extracted shared function itself (no tRPC caller layer
// at all), on top of the integration coverage in reschedule.test.ts and
// validate-consistency.test.ts. These exist to prove the extraction produced a genuinely
// standalone, directly-testable unit - not to re-cover every scenario already exercised
// through the router.

describe("resolveRescheduleTarget (unit)", () => {
  let db: TestDb;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function bookedMember(startsAt = hoursFromFixedNow(48), className = "Sunrise Yoga") {
    const cls = await makeClass(db, { name: className, startsAt, capacity: 5 });
    const user = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, { userId: user.id, planId: plan.id, creditsRemaining: 10 });
    const booking = await callerAs(db, user).bookings.book({ classId: cls.id });
    return { cls, user, booking };
  }

  it("returns ok:true with the resolved rows and targetIsFull for a valid reschedule", async () => {
    const { cls, user, booking } = await bookedMember();
    const target = await makeClass(db, { name: cls.name, startsAt: hoursFromFixedNow(72) });

    const result = await resolveRescheduleTarget(db, {
      fromBookingId: booking.id,
      toClassId: target.id,
      userId: user.id,
    });

    expect(result).toMatchObject({
      ok: true,
      targetIsFull: false,
      originalBooking: { id: booking.id },
      targetClass: { id: target.id },
    });
  });

  it("returns ok:false / NOT_FOUND for a booking id that doesn't exist", async () => {
    const result = await resolveRescheduleTarget(db, {
      fromBookingId: 999999,
      toClassId: 1,
      userId: 1,
    });

    expect(result).toEqual({ ok: false, code: "NOT_FOUND", reason: "Booking not found." });
  });

  it("returns ok:false / FORBIDDEN when the requesting user does not own the booking", async () => {
    const { cls, booking } = await bookedMember();
    const target = await makeClass(db, { name: cls.name, startsAt: hoursFromFixedNow(72) });
    const stranger = await makeUser(db);

    const result = await resolveRescheduleTarget(db, {
      fromBookingId: booking.id,
      toClassId: target.id,
      userId: stranger.id,
    });

    expect(result).toEqual({
      ok: false,
      code: "FORBIDDEN",
      reason: "You cannot reschedule this booking.",
    });
  });

  it(`returns ok:false / BAD_REQUEST when fewer than ${FREE_RESCHEDULE_HOURS}h remain before the original class`, async () => {
    const { cls, user, booking } = await bookedMember(hoursFromFixedNow(FREE_RESCHEDULE_HOURS - 0.01));
    const target = await makeClass(db, { name: cls.name, startsAt: hoursFromFixedNow(72) });

    const result = await resolveRescheduleTarget(db, {
      fromBookingId: booking.id,
      toClassId: target.id,
      userId: user.id,
    });

    expect(result).toEqual({
      ok: false,
      code: "BAD_REQUEST",
      reason: `You can only reschedule up to ${FREE_RESCHEDULE_HOURS} hours before the class starts.`,
    });
  });
});
