import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as schema from "@/db/schema";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "../helpers/test-db";
import { callerAs } from "../helpers/caller";
import { makeUser, makeClass, makeCompany, linkCompanyMember } from "../helpers/fixtures";
import { FIXED_NOW, hoursFromFixedNow } from "../helpers/time";
import { CORPORATE_FREE_CANCELLATION_HOURS } from "@/server/routers/corporate-bookings";

// Category E: CORPORATE BOOKINGS - characterizes src/server/routers/corporate-bookings.ts.
// This router is a parallel implementation of bookings.ts against companies/corporateBookings
// instead of memberships/bookings; several of these tests exist specifically to capture where
// the two diverge (see Phase 0 report, section 10).

describe("corporateBookings", () => {
  let db: TestDb;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function corporateMember(creditPoolBalance = 20) {
    const company = await makeCompany(db, { creditPoolBalance });
    const user = await makeUser(db);
    await linkCompanyMember(db, { userId: user.id, companyId: company.id });
    return { company, user };
  }

  it("book: deducts the class's credit cost from the company pool, not from any personal membership", async () => {
    const { company, user } = await corporateMember(20);
    const cls = await makeClass(db, { creditCost: 4, capacity: 5 });

    const booking = await callerAs(db, user).corporateBookings.book({ classId: cls.id });

    expect(booking.status).toBe("booked");
    expect(booking.creditsUsed).toBe(4);

    const updatedCompany = await db
      .select()
      .from(schema.companies)
      .where(eq(schema.companies.id, company.id))
      .get();
    expect(updatedCompany?.creditPoolBalance).toBe(16);
  });

  it("book: rejects with FORBIDDEN when the company pool has insufficient credits", async () => {
    const { user } = await corporateMember(2);
    const cls = await makeClass(db, { creditCost: 3 });

    await expect(
      callerAs(db, user).corporateBookings.book({ classId: cls.id }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Your company does not have enough credits.",
    });
  });

  it("book: rejects with FORBIDDEN when the member isn't linked to any active company", async () => {
    const user = await makeUser(db);
    const cls = await makeClass(db);

    await expect(
      callerAs(db, user).corporateBookings.book({ classId: cls.id }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "You are not linked to an active company.",
    });
  });

  it("book: full class waitlists the corporate booking without touching the pool", async () => {
    const cls = await makeClass(db, { capacity: 1, creditCost: 3 });
    const filler = await corporateMember(20);
    await callerAs(db, filler.user).corporateBookings.book({ classId: cls.id });

    const { company, user } = await corporateMember(20);
    const booking = await callerAs(db, user).corporateBookings.book({ classId: cls.id });

    expect(booking.status).toBe("waitlisted");
    expect(booking.creditsUsed).toBe(0);

    const updatedCompany = await db
      .select()
      .from(schema.companies)
      .where(eq(schema.companies.id, company.id))
      .get();
    expect(updatedCompany?.creditPoolBalance).toBe(20);
  });

  it(`cancel: >= ${CORPORATE_FREE_CANCELLATION_HOURS}h before class start refunds the pool`, async () => {
    const { company, user } = await corporateMember(20);
    const cls = await makeClass(db, {
      creditCost: 5,
      startsAt: hoursFromFixedNow(CORPORATE_FREE_CANCELLATION_HOURS),
    });
    const booking = await callerAs(db, user).corporateBookings.book({ classId: cls.id });

    const result = await callerAs(db, user).corporateBookings.cancel({
      bookingId: booking.id,
    });

    expect(result).toEqual({ ok: true, refunded: true });
    const updatedCompany = await db
      .select()
      .from(schema.companies)
      .where(eq(schema.companies.id, company.id))
      .get();
    expect(updatedCompany?.creditPoolBalance).toBe(20);
  });

  it(`cancel: < ${CORPORATE_FREE_CANCELLATION_HOURS}h before class start does not refund the pool`, async () => {
    const { company, user } = await corporateMember(20);
    const cls = await makeClass(db, {
      creditCost: 5,
      startsAt: hoursFromFixedNow(CORPORATE_FREE_CANCELLATION_HOURS - 0.01),
    });
    const booking = await callerAs(db, user).corporateBookings.book({ classId: cls.id });

    const result = await callerAs(db, user).corporateBookings.cancel({
      bookingId: booking.id,
    });

    expect(result).toEqual({ ok: true, refunded: false });
    const updatedCompany = await db
      .select()
      .from(schema.companies)
      .where(eq(schema.companies.id, company.id))
      .get();
    expect(updatedCompany?.creditPoolBalance).toBe(15);
  });

  it("cancel: freeing a booked spot promotes the earliest-queued waitlisted corporate booking and charges the pool", async () => {
    const cls = await makeClass(db, { capacity: 1, creditCost: 4, startsAt: hoursFromFixedNow(48) });

    const holder = await corporateMember(20);
    const holderBooking = await callerAs(db, holder.user).corporateBookings.book({
      classId: cls.id,
    });

    const waiting = await corporateMember(20);
    const waitlisted = await callerAs(db, waiting.user).corporateBookings.book({
      classId: cls.id,
    });
    expect(waitlisted.status).toBe("waitlisted");

    await callerAs(db, holder.user).corporateBookings.cancel({ bookingId: holderBooking.id });

    const promoted = await db
      .select()
      .from(schema.corporateBookings)
      .where(eq(schema.corporateBookings.id, waitlisted.id))
      .get();
    expect(promoted?.status).toBe("booked");
    expect(promoted?.creditsUsed).toBe(4);

    const waitingCompany = await db
      .select()
      .from(schema.companies)
      .where(eq(schema.companies.id, waiting.company.id))
      .get();
    expect(waitingCompany?.creditPoolBalance).toBe(16); // 20 - 4, pool had enough
  });

  it(
    "cancel: known accounting divergence - if the promoted company's pool is now too low, the " +
      "promotion still marks the booking booked/creditsUsed but the pool is left untouched " +
      "(unlike the personal-booking path, which always floors at zero)",
    async () => {
      const cls = await makeClass(db, { capacity: 1, creditCost: 5, startsAt: hoursFromFixedNow(48) });

      const holder = await corporateMember(20);
      const holderBooking = await callerAs(db, holder.user).corporateBookings.book({
        classId: cls.id,
      });

      const waiting = await corporateMember(5); // enough to join the waitlist right now ...
      const waitlisted = await callerAs(db, waiting.user).corporateBookings.book({
        classId: cls.id,
      });
      expect(waitlisted.status).toBe("waitlisted");

      // ... but by promotion time the pool has since dropped below the class's cost.
      await db
        .update(schema.companies)
        .set({ creditPoolBalance: 1 })
        .where(eq(schema.companies.id, waiting.company.id));

      await callerAs(db, holder.user).corporateBookings.cancel({ bookingId: holderBooking.id });

      const promoted = await db
        .select()
        .from(schema.corporateBookings)
        .where(eq(schema.corporateBookings.id, waitlisted.id))
        .get();
      // marked booked and stamped with the full cost even though the pool couldn't cover it
      expect(promoted?.status).toBe("booked");
      expect(promoted?.creditsUsed).toBe(5);

      const waitingCompany = await db
        .select()
        .from(schema.companies)
        .where(eq(schema.companies.id, waiting.company.id))
        .get();
      // pool is left at 1, NOT floored to 0 the way the personal-booking path would
      expect(waitingCompany?.creditPoolBalance).toBe(1);
    },
  );

  it("markAttended: marks the corporate booking attended and inserts a checkins row with bookingId left null (current behavior)", async () => {
    const { user } = await corporateMember(20);
    const cls = await makeClass(db, { startsAt: hoursFromFixedNow(1) });
    const booking = await callerAs(db, user).corporateBookings.book({ classId: cls.id });

    const staff = await makeUser(db, { role: "admin" });
    await callerAs(db, staff).corporateBookings.markAttended({
      bookingId: booking.id,
      source: "front_desk",
    });

    const updated = await db
      .select()
      .from(schema.corporateBookings)
      .where(eq(schema.corporateBookings.id, booking.id))
      .get();
    expect(updated?.status).toBe("attended");

    const checkinRows = await db
      .select()
      .from(schema.checkins)
      .where(eq(schema.checkins.userId, user.id));
    expect(checkinRows).toHaveLength(1);
    expect(checkinRows[0].bookingId).toBeNull();
  });
});
