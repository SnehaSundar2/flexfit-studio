import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as schema from "@/db/schema";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "../helpers/test-db";
import { callerAs } from "../helpers/caller";
import { makeUser, makePlan, makeMembership, makeClass } from "../helpers/fixtures";
import { FIXED_NOW } from "../helpers/time";

// Phase 2C characterized (and Phase 2D fixed) two concurrency problems in bookings.ts:
//
// 1. The credit race, below: bookings.book's credit-sufficiency check used to be a
//    read-then-write on memberships.creditsRemaining - SELECT the current balance into a
//    JS variable, do other work, then UPDATE using that JS-held value. Phase 2D replaced
//    this (personal-credit.ts's reservePersonalCredit) with a single atomic conditional
//    UPDATE (`creditsRemaining = creditsRemaining - cost WHERE ... AND creditsRemaining
//    >= cost`), closing the race - see the "concurrency: bookings.book credit race"
//    block below for the new, fixed behavior this test now pins.
// 2. The waitlist-promotion race in bookings.cancel, further down - NOT fixed by this
//    change, still characterizing its original (racy) behavior. See
//    services/waitlist.ts and documents/testing.md.
//
// These tests fire two real, concurrent tRPC calls (via Promise.allSettled against the
// real routers, no mocking) to establish what the current implementation actually does.
//
// Determinism note: every scenario below was run repeatedly (5-10+ trials each) during
// development and produced an *identical* outcome every single time in this environment
// (a single Node process, one in-memory libsql connection per test). That's expected -
// see "Important observations" in documents/testing.md for why this determinism is
// environment-specific and not evidence that the same interleaving is guaranteed against
// a different runtime/database backend. The assertions below pin the exact behavior
// observed here, the same way every other characterization test in this suite does.

describe("concurrency: bookings.book credit race", () => {
  let db: TestDb;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it(
    "FIXED (Phase 2D): two concurrent bookings against two different classes, with " +
      "only enough credit for one, result in exactly one confirmed booking - the other " +
      "is rejected with the existing insufficient-credit error, the final balance is " +
      "0, and no credit is double-spent",
    async () => {
      const user = await makeUser(db);
      const plan = await makePlan(db);
      const membership = await makeMembership(db, {
        userId: user.id,
        planId: plan.id,
        creditsRemaining: 1,
      });
      const classA = await makeClass(db, { creditCost: 1, capacity: 10 });
      const classB = await makeClass(db, { creditCost: 1, capacity: 10 });

      const results = await Promise.allSettled([
        callerAs(db, user).bookings.book({ classId: classA.id }),
        callerAs(db, user).bookings.book({ classId: classB.id }),
      ]);

      // Exactly one request succeeds and one is rejected - which physical request
      // "wins" isn't asserted (it's a race), only that precisely one of each occurs.
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      // The losing request gets the exact same error the non-concurrent
      // insufficient-credit case already used - no new error shape introduced.
      const rejection = rejected[0] as PromiseRejectedResult;
      expect(rejection.reason).toMatchObject({
        code: "FORBIDDEN",
        message: "Not enough class credits remaining.",
      });

      const confirmedBookings = (
        await db.select().from(schema.bookings).where(eq(schema.bookings.userId, user.id))
      ).filter((b) => b.status === "booked");
      expect(confirmedBookings).toHaveLength(1);
      expect(confirmedBookings[0].creditsUsed).toBe(1);

      const finalMembership = await db
        .select()
        .from(schema.memberships)
        .where(eq(schema.memberships.id, membership.id))
        .get();
      // Exactly one decrement, floor never crossed, no double-spend.
      expect(finalMembership?.creditsRemaining).toBe(0);
    },
  );
});

describe("concurrency: bookings.cancel waitlist-promotion race", () => {
  let db: TestDb;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function staffedMember(creditsRemaining = 10) {
    const user = await makeUser(db);
    const plan = await makePlan(db);
    await makeMembership(db, { userId: user.id, planId: plan.id, creditsRemaining });
    return user;
  }

  it(
    "FIXED (Phase 2D): two holders cancelling concurrently, with a single waitlisted " +
      "member, promotes that member exactly once - the atomic claim in " +
      "promoteNextPersonalWaitlisted guarantees the second cancellation's attempt finds " +
      "nothing left to claim (the row already flipped to 'booked'), so its credit " +
      "charge is never even attempted, not just coincidentally masked by a lost update",
    async () => {
      const cls = await makeClass(db, { capacity: 2, creditCost: 2 });

      const holder1 = await staffedMember();
      const holder1Booking = await callerAs(db, holder1).bookings.book({ classId: cls.id });
      const holder2 = await staffedMember();
      const holder2Booking = await callerAs(db, holder2).bookings.book({ classId: cls.id });

      const waiter = await staffedMember(10);
      const waiterBooking = await callerAs(db, waiter).bookings.book({ classId: cls.id });
      expect(waiterBooking.status).toBe("waitlisted");

      const [cancel1, cancel2] = await Promise.allSettled([
        callerAs(db, holder1).bookings.cancel({ bookingId: holder1Booking.id }),
        callerAs(db, holder2).bookings.cancel({ bookingId: holder2Booking.id }),
      ]);

      // Neither cancellation errors - a losing promotion attempt is not a failure, it's
      // simply "nobody was waitlisted" from that request's point of view.
      expect(cancel1.status).toBe("fulfilled");
      expect(cancel2.status).toBe("fulfilled");

      const finalWaiterBooking = await db
        .select()
        .from(schema.bookings)
        .where(eq(schema.bookings.id, waiterBooking.id))
        .get();
      expect(finalWaiterBooking?.status).toBe("booked");
      expect(finalWaiterBooking?.creditsUsed).toBe(2);

      const finalWaiterMembership = await db
        .select()
        .from(schema.memberships)
        .where(eq(schema.memberships.userId, waiter.id))
        .get();
      // 10 - 2 = 8, guaranteed by construction now: the atomic claim structurally
      // prevents a second promotion attempt on the same row, so exactly one call to
      // chargePromotedMemberCredit can ever happen for this booking - not 6 (double
      // charge) and not merely "usually 8 due to a lost update coincidentally landing
      // on the same number", which was the pre-fix ambiguity.
      expect(finalWaiterMembership?.creditsRemaining).toBe(8);
    },
  );

  it(
    "FIXED (Phase 2D): with TWO waitlisted members and two concurrent cancellations " +
      "(two spots freed), BOTH waitlisted members are now promoted, in FIFO order - " +
      "each concurrent atomic claim picks a different row (the earliest still-waitlisted " +
      "one at the moment it runs), so the second waitlisted member is no longer starved " +
      "the way the pre-fix code left them",
    async () => {
      const cls = await makeClass(db, { capacity: 2, creditCost: 1 });

      const holder1 = await staffedMember();
      const holder1Booking = await callerAs(db, holder1).bookings.book({ classId: cls.id });
      const holder2 = await staffedMember();
      const holder2Booking = await callerAs(db, holder2).bookings.book({ classId: cls.id });

      const waiter1 = await staffedMember();
      const waiter1Booking = await callerAs(db, waiter1).bookings.book({ classId: cls.id });
      const waiter2 = await staffedMember();
      const waiter2Booking = await callerAs(db, waiter2).bookings.book({ classId: cls.id });
      expect(waiter1Booking.status).toBe("waitlisted");
      expect(waiter2Booking.status).toBe("waitlisted");

      const [cancel1, cancel2] = await Promise.allSettled([
        callerAs(db, holder1).bookings.cancel({ bookingId: holder1Booking.id }),
        callerAs(db, holder2).bookings.cancel({ bookingId: holder2Booking.id }),
      ]);
      expect(cancel1.status).toBe("fulfilled");
      expect(cancel2.status).toBe("fulfilled");

      const finalWaiter1 = await db
        .select()
        .from(schema.bookings)
        .where(eq(schema.bookings.id, waiter1Booking.id))
        .get();
      const finalWaiter2 = await db
        .select()
        .from(schema.bookings)
        .where(eq(schema.bookings.id, waiter2Booking.id))
        .get();

      expect(finalWaiter1?.status).toBe("booked"); // earliest-queued: promoted first
      expect(finalWaiter2?.status).toBe("booked"); // no longer stranded - promoted too
      expect(finalWaiter1?.creditsUsed).toBe(1);
      expect(finalWaiter2?.creditsUsed).toBe(1);

      // Each promoted member is charged exactly once - no double-claim of either row.
      const finalMembership1 = await db
        .select()
        .from(schema.memberships)
        .where(eq(schema.memberships.userId, waiter1.id))
        .get();
      const finalMembership2 = await db
        .select()
        .from(schema.memberships)
        .where(eq(schema.memberships.userId, waiter2.id))
        .get();
      expect(finalMembership1?.creditsRemaining).toBe(9);
      expect(finalMembership2?.creditsRemaining).toBe(9);
    },
  );
});

// Phase 2D CAPACITY CONCURRENCY FIX.
//
// bookings.book's capacity check (services/booking-eligibility.ts's `isClassFull`) used
// to have the same read-then-decide shape as the (now-fixed) credit check: a SELECT
// count(*) of confirmed bookings, compared in JS against the class's capacity, followed
// by a separate INSERT - never atomic. Confirmed racing in Phase 2D Step 3 (15/15
// trials: both concurrent bookings succeeded, capacity 1 ended up with 2 "booked" rows).
// Phase 2D's capacity fix closed it with `tryClaimPersonalBookedSlot`/
// `tryClaimCorporateBookedSlot` (services/booking-eligibility.ts): a single atomic
// `INSERT ... SELECT ... WHERE (live booked count) < capacity` statement, so the losing
// concurrent request's attempt finds capacity already full and gracefully falls back to
// waitlisting - exactly the outcome "the class is full" already produces sequentially,
// not a new error.
//
// Determinism note: both the original bug (Step 3, 15 trials) and this fix (10+ trials
// below) were run repeatedly during development and produced identical outcomes every
// time. Same environment-specific caveat as the other tests in this file applies - see
// "Important observations" in documents/testing.md.
describe("concurrency: bookings.book capacity race", () => {
  let db: TestDb;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it(
    "FIXED (Phase 2D): two different members concurrently booking the same class with " +
      "capacity 1 result in exactly one confirmed 'booked' row - the loser is " +
      "gracefully waitlisted (the existing full-capacity behavior, not a new error), " +
      "confirmed bookings never exceed capacity, and credit accounting is correct for " +
      "both outcomes (the booked member is charged, the waitlisted one is not)",
    async () => {
      const cls = await makeClass(db, { capacity: 1, creditCost: 1 });

      const user1 = await makeUser(db);
      const plan1 = await makePlan(db);
      const membership1 = await makeMembership(db, {
        userId: user1.id,
        planId: plan1.id,
        creditsRemaining: 10,
      });

      const user2 = await makeUser(db);
      const plan2 = await makePlan(db);
      const membership2 = await makeMembership(db, {
        userId: user2.id,
        planId: plan2.id,
        creditsRemaining: 10,
      });

      const results = await Promise.allSettled([
        callerAs(db, user1).bookings.book({ classId: cls.id }),
        callerAs(db, user2).bookings.book({ classId: cls.id }),
      ]);

      // Neither request errors - the loser is waitlisted, not rejected, matching the
      // existing (non-concurrent) full-capacity behavior exactly.
      expect(results[0].status).toBe("fulfilled");
      expect(results[1].status).toBe("fulfilled");

      const rows = await db
        .select()
        .from(schema.bookings)
        .where(eq(schema.bookings.classId, cls.id));
      const booked = rows.filter((r) => r.status === "booked");
      const waitlisted = rows.filter((r) => r.status === "waitlisted");

      // The fix: confirmed bookings never exceed capacity.
      expect(booked).toHaveLength(1);
      expect(waitlisted).toHaveLength(1);
      expect(booked[0].creditsUsed).toBe(1);
      expect(waitlisted[0].creditsUsed).toBe(0);

      // The booked member's credit was spent; the waitlisted member's was reserved
      // then correctly restored when their atomic capacity claim came back empty -
      // no credit lost, no credit double-spent, no negative balance.
      const finalMembership1 = await db
        .select()
        .from(schema.memberships)
        .where(eq(schema.memberships.id, membership1.id))
        .get();
      const finalMembership2 = await db
        .select()
        .from(schema.memberships)
        .where(eq(schema.memberships.id, membership2.id))
        .get();
      const balances = [finalMembership1?.creditsRemaining, finalMembership2?.creditsRemaining];
      expect(balances.sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([9, 10]); // one charged, one fully refunded
    },
  );
});
