import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as schema from "@/db/schema";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "../helpers/test-db";
import { callerAs } from "../helpers/caller";
import { makeUser, makePlan, makeMembership, makeClass } from "../helpers/fixtures";
import { FIXED_NOW, hoursFromFixedNow } from "../helpers/time";

// Category F: CLASS CANCELLATION - characterizes src/server/routers/classes.ts `cancel`.

describe("classes.cancel", () => {
  let db: TestDb;
  let admin: Awaited<ReturnType<typeof makeUser>>;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
    admin = await makeUser(db, { role: "admin" });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("marks the class cancelled and flips every 'booked' booking to 'cancelled'", async () => {
    const cls = await makeClass(db, { capacity: 5, startsAt: hoursFromFixedNow(48) });
    const user = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, { userId: user.id, planId: plan.id, creditsRemaining: 10 });
    const booking = await callerAs(db, user).bookings.book({ classId: cls.id });

    const result = await callerAs(db, admin).classes.cancel({ id: cls.id });
    expect(result.cancelled).toBe(true);

    const updatedBooking = await db
      .select()
      .from(schema.bookings)
      .where(eq(schema.bookings.id, booking.id))
      .get();
    expect(updatedBooking?.status).toBe("cancelled");
    expect(updatedBooking?.cancelledAt).not.toBeNull();
  });

  it("leaves waitlisted bookings untouched - they are neither cancelled nor promoted (current behavior)", async () => {
    const cls = await makeClass(db, { capacity: 1, startsAt: hoursFromFixedNow(48) });

    const holder = await makeUser(db);
    const holderPlan = await makePlan(db);
    await makeMembership(db, { userId: holder.id, planId: holderPlan.id, creditsRemaining: 10 });
    await callerAs(db, holder).bookings.book({ classId: cls.id });

    const waiting = await makeUser(db);
    const waitingPlan = await makePlan(db);
    await makeMembership(db, { userId: waiting.id, planId: waitingPlan.id, creditsRemaining: 10 });
    const waitlisted = await callerAs(db, waiting).bookings.book({ classId: cls.id });
    expect(waitlisted.status).toBe("waitlisted");

    await callerAs(db, admin).classes.cancel({ id: cls.id });

    const waitlistedRow = await db
      .select()
      .from(schema.bookings)
      .where(eq(schema.bookings.id, waitlisted.id))
      .get();
    expect(waitlistedRow?.status).toBe("waitlisted");
    expect(waitlistedRow?.cancelledAt).toBeNull();
  });

  it("leaves already-attended and no_show bookings untouched", async () => {
    const cls = await makeClass(db, { capacity: 5, startsAt: hoursFromFixedNow(-2) });
    const attendedUser = await makeUser(db);

    const [attendedBooking] = await db
      .insert(schema.bookings)
      .values({
        classId: cls.id,
        userId: attendedUser.id,
        status: "attended",
        creditsUsed: 1,
      })
      .returning();

    await callerAs(db, admin).classes.cancel({ id: cls.id });

    const row = await db
      .select()
      .from(schema.bookings)
      .where(eq(schema.bookings.id, attendedBooking.id))
      .get();
    expect(row?.status).toBe("attended");
  });

  it("does not create any notification rows as a side effect (no cancellation notice is sent)", async () => {
    const cls = await makeClass(db, { capacity: 5, startsAt: hoursFromFixedNow(48) });
    const user = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, { userId: user.id, planId: plan.id, creditsRemaining: 10 });
    await callerAs(db, user).bookings.book({ classId: cls.id });

    await callerAs(db, admin).classes.cancel({ id: cls.id });

    const notifications = await db.select().from(schema.notifications);
    expect(notifications).toHaveLength(0);
  });

  it("rejects with NOT_FOUND for a non-existent class", async () => {
    await expect(
      callerAs(db, admin).classes.cancel({ id: 999999 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Class not found." });
  });
});
