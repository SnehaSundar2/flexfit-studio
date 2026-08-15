import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createTestDb, type TestDb } from "../helpers/test-db";
import { callerAs } from "../helpers/caller";
import { makeUser, makePlan, makeMembership, makeClass } from "../helpers/fixtures";
import { FIXED_NOW, hoursFromFixedNow } from "../helpers/time";
import { FREE_RESCHEDULE_HOURS } from "@/server/routers/reschedules";

// Category D: `reschedules.validateReschedule` (a read-only preview query) duplicates the
// validation logic inside `reschedules.reschedule` (the mutation) almost line-for-line.
// These tests assert the two never disagree about whether a given reschedule is allowed,
// and that the mutation's rejection reason matches what the preview said it would be.

describe("validateReschedule agrees with reschedule", () => {
  let db: TestDb;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function bookedMember(startsAt = hoursFromFixedNow(48), className = "Sunrise Yoga") {
    const cls = await makeClass(db, { name: className, startsAt, capacity: 5, creditCost: 1 });
    const user = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, { userId: user.id, planId: plan.id, creditsRemaining: 10 });
    const booking = await callerAs(db, user).bookings.book({ classId: cls.id });
    return { cls, user, booking };
  }

  it("agree: a fully valid reschedule to an open target class", async () => {
    const { cls, user, booking } = await bookedMember();
    const target = await makeClass(db, { name: cls.name, startsAt: hoursFromFixedNow(72) });

    const preview = await callerAs(db, user).reschedules.validateReschedule({
      fromBookingId: booking.id,
      toClassId: target.id,
    });
    expect(preview).toEqual({ valid: true, targetIsFull: false });

    const outcome = await callerAs(db, user).reschedules.reschedule({
      fromBookingId: booking.id,
      toClassId: target.id,
    });
    expect(outcome.newStatus).toBe("booked");
  });

  it("agree: valid reschedule to a full target class waitlists, matching the preview's targetIsFull flag", async () => {
    const { cls, user, booking } = await bookedMember();
    const target = await makeClass(db, { name: cls.name, startsAt: hoursFromFixedNow(72), capacity: 1 });

    const filler = await makeUser(db);
    const fillerPlan = await makePlan(db);
    await makeMembership(db, { userId: filler.id, planId: fillerPlan.id, creditsRemaining: 10 });
    await callerAs(db, filler).bookings.book({ classId: target.id });

    const preview = await callerAs(db, user).reschedules.validateReschedule({
      fromBookingId: booking.id,
      toClassId: target.id,
    });
    expect(preview).toEqual({ valid: true, targetIsFull: true });

    const outcome = await callerAs(db, user).reschedules.reschedule({
      fromBookingId: booking.id,
      toClassId: target.id,
    });
    expect(outcome.newStatus).toBe("waitlisted");
  });

  it("agree: booking not found", async () => {
    const user = await makeUser(db);
    const target = await makeClass(db, { startsAt: hoursFromFixedNow(72) });

    const preview = await callerAs(db, user).reschedules.validateReschedule({
      fromBookingId: 999999,
      toClassId: target.id,
    });
    expect(preview).toEqual({ valid: false, reason: "Booking not found." });

    await expect(
      callerAs(db, user).reschedules.reschedule({ fromBookingId: 999999, toClassId: target.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: preview.reason });
  });

  it("agree: booking belongs to a different member", async () => {
    const { cls, booking } = await bookedMember();
    const target = await makeClass(db, { name: cls.name, startsAt: hoursFromFixedNow(72) });
    const stranger = await makeUser(db);

    const preview = await callerAs(db, stranger).reschedules.validateReschedule({
      fromBookingId: booking.id,
      toClassId: target.id,
    });
    expect(preview).toEqual({ valid: false, reason: "You cannot reschedule this booking." });

    await expect(
      callerAs(db, stranger).reschedules.reschedule({
        fromBookingId: booking.id,
        toClassId: target.id,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: preview.reason });
  });

  it("agree: booking is no longer active (already cancelled)", async () => {
    const { cls, user, booking } = await bookedMember();
    await callerAs(db, user).bookings.cancel({ bookingId: booking.id });
    const target = await makeClass(db, { name: cls.name, startsAt: hoursFromFixedNow(72) });

    const preview = await callerAs(db, user).reschedules.validateReschedule({
      fromBookingId: booking.id,
      toClassId: target.id,
    });
    expect(preview).toEqual({ valid: false, reason: "This booking is no longer active." });

    await expect(
      callerAs(db, user).reschedules.reschedule({ fromBookingId: booking.id, toClassId: target.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: preview.reason });
  });

  it(`agree: fewer than ${FREE_RESCHEDULE_HOURS}h remain before the original class`, async () => {
    const { cls, user, booking } = await bookedMember(hoursFromFixedNow(FREE_RESCHEDULE_HOURS - 0.01));
    const target = await makeClass(db, { name: cls.name, startsAt: hoursFromFixedNow(72) });

    const preview = await callerAs(db, user).reschedules.validateReschedule({
      fromBookingId: booking.id,
      toClassId: target.id,
    });
    expect(preview.valid).toBe(false);

    await expect(
      callerAs(db, user).reschedules.reschedule({ fromBookingId: booking.id, toClassId: target.id }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: (preview as { reason: string }).reason,
    });
  });

  it("agree: target class is the same class the member is already booked into", async () => {
    const { cls, user, booking } = await bookedMember();

    const preview = await callerAs(db, user).reschedules.validateReschedule({
      fromBookingId: booking.id,
      toClassId: cls.id,
    });
    expect(preview).toEqual({ valid: false, reason: "You are already booked for this class." });

    await expect(
      callerAs(db, user).reschedules.reschedule({ fromBookingId: booking.id, toClassId: cls.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: preview.reason });
  });

  it("agree: target class has been cancelled", async () => {
    const { cls, user, booking } = await bookedMember();
    const target = await makeClass(db, {
      name: cls.name,
      startsAt: hoursFromFixedNow(72),
      cancelled: true,
    });

    const preview = await callerAs(db, user).reschedules.validateReschedule({
      fromBookingId: booking.id,
      toClassId: target.id,
    });
    expect(preview).toEqual({ valid: false, reason: "This class has been cancelled." });

    await expect(
      callerAs(db, user).reschedules.reschedule({ fromBookingId: booking.id, toClassId: target.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: preview.reason });
  });

  it("agree: member already has an active booking on the target class", async () => {
    const { cls, user, booking } = await bookedMember();
    const target = await makeClass(db, { name: cls.name, startsAt: hoursFromFixedNow(72) });
    await callerAs(db, user).bookings.book({ classId: target.id });

    const preview = await callerAs(db, user).reschedules.validateReschedule({
      fromBookingId: booking.id,
      toClassId: target.id,
    });
    expect(preview).toEqual({
      valid: false,
      reason: "You already have an active booking for this class.",
    });

    await expect(
      callerAs(db, user).reschedules.reschedule({ fromBookingId: booking.id, toClassId: target.id }),
    ).rejects.toMatchObject({ code: "CONFLICT", message: preview.reason });
  });
});
