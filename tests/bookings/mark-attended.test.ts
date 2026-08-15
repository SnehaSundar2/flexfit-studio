import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as schema from "@/db/schema";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "../helpers/test-db";
import { callerAs } from "../helpers/caller";
import { makeUser, makePlan, makeMembership, makeClass } from "../helpers/fixtures";
import { FIXED_NOW, hoursFromFixedNow, daysFromFixedNow } from "../helpers/time";

// Phase 2B, Objective 2C: bookings.markAttended - characterizes
// src/server/routers/bookings.ts `markAttended`, including the previously identified
// (Phase 0/1) lack of server-side membership/credit validation. Per the phase
// instructions, behavior that looks questionable is characterized here, not fixed.

describe("bookings.markAttended", () => {
  let db: TestDb;
  let staff: Awaited<ReturnType<typeof makeUser>>;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
    staff = await makeUser(db, { role: "admin" });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function bookedMember(classOverrides: Partial<typeof schema.classes.$inferInsert> = {}) {
    const cls = await makeClass(db, { capacity: 5, ...classOverrides });
    const user = await makeUser(db);
    const plan = await makePlan(db);
    const membership = await makeMembership(db, {
      userId: user.id,
      planId: plan.id,
      creditsRemaining: 10,
    });
    const booking = await callerAs(db, user).bookings.book({ classId: cls.id });
    return { cls, user, plan, membership, booking };
  }

  it("marks a booked booking attended and records a checkin with source defaulting to front_desk", async () => {
    const { user, booking } = await bookedMember();

    const result = await callerAs(db, staff).bookings.markAttended({ bookingId: booking.id });
    expect(result).toEqual({ ok: true });

    const updated = await db
      .select()
      .from(schema.bookings)
      .where(eq(schema.bookings.id, booking.id))
      .get();
    expect(updated?.status).toBe("attended");

    const checkinRows = await db
      .select()
      .from(schema.checkins)
      .where(eq(schema.checkins.userId, user.id));
    expect(checkinRows).toHaveLength(1);
    expect(checkinRows[0].bookingId).toBe(booking.id);
    expect(checkinRows[0].source).toBe("front_desk");
  });

  it("records the given source (e.g. kiosk) instead of the default", async () => {
    const { booking } = await bookedMember();

    await callerAs(db, staff).bookings.markAttended({ bookingId: booking.id, source: "kiosk" });

    const [checkin] = await db
      .select()
      .from(schema.checkins)
      .where(eq(schema.checkins.bookingId, booking.id));
    expect(checkin.source).toBe("kiosk");
  });

  it("rejects with NOT_FOUND for a booking id that doesn't exist", async () => {
    await expect(
      callerAs(db, staff).bookings.markAttended({ bookingId: 999999 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Booking not found." });
  });

  it("rejects a waitlisted booking - only confirmed ('booked') bookings can be checked in", async () => {
    const filler = await bookedMember({ capacity: 1 }); // fills the class's one spot
    const user = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, { userId: user.id, planId: plan.id, creditsRemaining: 10 });
    const waitlisted = await callerAs(db, user).bookings.book({ classId: filler.cls.id });
    expect(waitlisted.status).toBe("waitlisted");

    await expect(
      callerAs(db, staff).bookings.markAttended({ bookingId: waitlisted.id }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Only confirmed bookings can be checked in.",
    });
  });

  it("is not idempotent - rejects a booking that has already been marked attended", async () => {
    const { booking } = await bookedMember();
    await callerAs(db, staff).bookings.markAttended({ bookingId: booking.id });

    await expect(
      callerAs(db, staff).bookings.markAttended({ bookingId: booking.id }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Only confirmed bookings can be checked in.",
    });
  });

  it("rejects a cancelled booking", async () => {
    const { user, booking } = await bookedMember({ startsAt: hoursFromFixedNow(48) });
    await callerAs(db, user).bookings.cancel({ bookingId: booking.id });

    await expect(
      callerAs(db, staff).bookings.markAttended({ bookingId: booking.id }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Only confirmed bookings can be checked in.",
    });
  });

  it("rejects a member (non-staff) caller with FORBIDDEN", async () => {
    const { user, booking } = await bookedMember();

    await expect(
      callerAs(db, user).bookings.markAttended({ bookingId: booking.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it(
    "known gap: succeeds even though the member's membership has already expired - " +
      "there is no server-side membership-validity check in markAttended",
    async () => {
      const { booking, membership } = await bookedMember();
      await db
        .update(schema.memberships)
        .set({ endDate: daysFromFixedNow(-1) })
        .where(eq(schema.memberships.id, membership.id));

      const result = await callerAs(db, staff).bookings.markAttended({ bookingId: booking.id });
      expect(result).toEqual({ ok: true });

      const updated = await db
        .select()
        .from(schema.bookings)
        .where(eq(schema.bookings.id, booking.id))
        .get();
      expect(updated?.status).toBe("attended");
    },
  );

  it(
    "known gap: succeeds even though the member's credits are at zero - there is no " +
      "server-side credit check in markAttended",
    async () => {
      const { booking, membership } = await bookedMember();
      await db
        .update(schema.memberships)
        .set({ creditsRemaining: 0 })
        .where(eq(schema.memberships.id, membership.id));

      const result = await callerAs(db, staff).bookings.markAttended({ bookingId: booking.id });
      expect(result).toEqual({ ok: true });
    },
  );

  it(
    "known gap: succeeds regardless of the class's start time - there is no time-window " +
      "check server-side (the kiosk UI's 2-hour window is a client-side filter only)",
    async () => {
      const future = await bookedMember({ startsAt: hoursFromFixedNow(500) });
      const resultFuture = await callerAs(db, staff).bookings.markAttended({
        bookingId: future.booking.id,
      });
      expect(resultFuture).toEqual({ ok: true });
    },
  );

  it(
    "known gap: succeeds even when the underlying class is marked cancelled - " +
      "markAttended never reads the classes table at all, only the booking's own status",
    async () => {
      const { cls, booking } = await bookedMember();
      await db
        .update(schema.classes)
        .set({ cancelled: true })
        .where(eq(schema.classes.id, cls.id));

      const result = await callerAs(db, staff).bookings.markAttended({ bookingId: booking.id });
      expect(result).toEqual({ ok: true });
    },
  );
});
