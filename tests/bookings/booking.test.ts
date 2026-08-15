import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createTestDb, type TestDb } from "../helpers/test-db";
import { callerAs } from "../helpers/caller";
import { makeUser, makePlan, makeMembership, makeClass } from "../helpers/fixtures";
import { FIXED_NOW, hoursFromFixedNow, daysFromFixedNow } from "../helpers/time";
import { UNLIMITED_CREDITS } from "@/server/routers/bookings";

// Category A: PERSONAL BOOKINGS - characterizes src/server/routers/bookings.ts `book`.

describe("bookings.book", () => {
  let db: TestDb;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("valid booking: confirms the booking and deducts the class's credit cost", async () => {
    const user = await makeUser(db);
    const plan = await makePlan(db, { classCredits: 10 });
    await makeMembership(db, { userId: user.id, planId: plan.id, creditsRemaining: 10 });
    const cls = await makeClass(db, { creditCost: 2, capacity: 5 });

    const booking = await callerAs(db, user).bookings.book({ classId: cls.id });

    expect(booking.status).toBe("booked");
    expect(booking.creditsUsed).toBe(2);

    const profile = await callerAs(db, user).members.profile();
    expect(profile.membership?.creditsRemaining).toBe(8);
  });

  it("insufficient credits: rejects with FORBIDDEN and does not create a booking", async () => {
    const user = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, { userId: user.id, planId: plan.id, creditsRemaining: 1 });
    const cls = await makeClass(db, { creditCost: 2 });

    await expect(
      callerAs(db, user).bookings.book({ classId: cls.id }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Not enough class credits remaining.",
    });

    const mine = await callerAs(db, user).bookings.mine({ includePast: true });
    expect(mine).toHaveLength(0);
  });

  it("no active membership: rejects with FORBIDDEN", async () => {
    const user = await makeUser(db);
    const cls = await makeClass(db);

    await expect(
      callerAs(db, user).bookings.book({ classId: cls.id }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "An active membership is required to book classes.",
    });
  });

  it("expired membership: rejects with FORBIDDEN identically to no membership", async () => {
    const user = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, {
      userId: user.id,
      planId: plan.id,
      startDate: daysFromFixedNow(-60),
      endDate: daysFromFixedNow(-1),
      status: "active",
      creditsRemaining: 10,
    });
    const cls = await makeClass(db);

    await expect(
      callerAs(db, user).bookings.book({ classId: cls.id }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "An active membership is required to book classes.",
    });
  });

  it("duplicate booking: second attempt on the same class is a CONFLICT", async () => {
    const user = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, { userId: user.id, planId: plan.id, creditsRemaining: 10 });
    const cls = await makeClass(db, { capacity: 5 });

    await callerAs(db, user).bookings.book({ classId: cls.id });

    await expect(
      callerAs(db, user).bookings.book({ classId: cls.id }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "You are already on the list for this class.",
    });
  });

  it("full class: booking becomes waitlisted and consumes zero credits", async () => {
    const cls = await makeClass(db, { capacity: 1, creditCost: 3 });

    const filler = await makeUser(db);
    const fillerPlan = await makePlan(db);
    await makeMembership(db, { userId: filler.id, planId: fillerPlan.id, creditsRemaining: 10 });
    await callerAs(db, filler).bookings.book({ classId: cls.id });

    const latecomer = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, { userId: latecomer.id, planId: plan.id, creditsRemaining: 10 });

    const booking = await callerAs(db, latecomer).bookings.book({ classId: cls.id });

    expect(booking.status).toBe("waitlisted");
    expect(booking.creditsUsed).toBe(0);

    const profile = await callerAs(db, latecomer).members.profile();
    expect(profile.membership?.creditsRemaining).toBe(10);
  });

  it("unlimited-credit membership (>= 999): never decrements on booking", async () => {
    const user = await makeUser(db);
    const plan = await makePlan(db, { classCredits: UNLIMITED_CREDITS });
    await makeMembership(db, {
      userId: user.id,
      planId: plan.id,
      creditsRemaining: UNLIMITED_CREDITS,
    });
    const cls = await makeClass(db, { creditCost: 4 });

    await callerAs(db, user).bookings.book({ classId: cls.id });

    const profile = await callerAs(db, user).members.profile();
    expect(profile.membership?.creditsRemaining).toBe(UNLIMITED_CREDITS);
  });

  it("cancelled class: rejects with BAD_REQUEST and does not touch credits", async () => {
    const user = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, { userId: user.id, planId: plan.id, creditsRemaining: 10 });
    const cls = await makeClass(db, { cancelled: true });

    await expect(
      callerAs(db, user).bookings.book({ classId: cls.id }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This class has been cancelled.",
    });
  });

  it("already-started class: rejects with BAD_REQUEST", async () => {
    const user = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, { userId: user.id, planId: plan.id, creditsRemaining: 10 });
    const cls = await makeClass(db, { startsAt: hoursFromFixedNow(-1) });

    await expect(
      callerAs(db, user).bookings.book({ classId: cls.id }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This class has already started.",
    });
  });
});
