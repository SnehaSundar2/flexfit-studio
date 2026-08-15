import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as schema from "@/db/schema";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "../helpers/test-db";
import { callerAs } from "../helpers/caller";
import { makeUser, makeClass, makeCompany, linkCompanyMember } from "../helpers/fixtures";
import { FIXED_NOW } from "../helpers/time";

// Phase 2D fixed the corporate credit-pool race this file characterizes.
// corporate-bookings.book's credit-pool consumption (services/corporate-credit.ts) used
// to read the company's creditPoolBalance, do other work, and later write a JS-computed
// `balance - cost` - never a SQL-relative update, never inside a transaction. Phase 2D
// replaced this (`reserveCompanyCredit`) with a single atomic conditional UPDATE
// (`creditPoolBalance = creditPoolBalance - cost WHERE ... AND creditPoolBalance >=
// cost`), closing the race using the same mechanism as the personal-credit fix
// (tests/bookings/concurrency.test.ts) - kept in its own file/function per corporate
// credit's separate policy (no "unlimited" concept), not merged with the personal path.
//
// Determinism note: this scenario was run 10 times (plus one additional detailed check
// of both bookings' individual creditsUsed/status) during the original characterization,
// and again after the fix, before being written into the fixed assertions below; every
// trial produced the identical outcome each time. Same environment-specific caveat as
// the personal-credit and capacity races applies - see "Important observations" in
// documents/testing.md.
describe("concurrency: corporateBookings.book credit-pool race", () => {
  let db: TestDb;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it(
    "FIXED (Phase 2D): two different employees of the same company, concurrently " +
      "booking two different classes (capacity isolated), with only enough pooled " +
      "credit for one, result in exactly one confirmed booking - the other is " +
      "rejected with the existing insufficient-company-credit error, the final pool " +
      "balance is 0, and no credit is double-spent",
    async () => {
      const company = await makeCompany(db, { creditPoolBalance: 1 });
      // two different classes, both with plenty of capacity, so the already-confirmed
      // capacity race cannot interfere with this credit-pool-only scenario
      const classA = await makeClass(db, { creditCost: 1, capacity: 10 });
      const classB = await makeClass(db, { creditCost: 1, capacity: 10 });

      const employee1 = await makeUser(db);
      await linkCompanyMember(db, { userId: employee1.id, companyId: company.id });
      const employee2 = await makeUser(db);
      await linkCompanyMember(db, { userId: employee2.id, companyId: company.id });

      const results = await Promise.allSettled([
        callerAs(db, employee1).corporateBookings.book({ classId: classA.id }),
        callerAs(db, employee2).corporateBookings.book({ classId: classB.id }),
      ]);

      // Exactly one request succeeds and one is rejected - which physical employee
      // "wins" isn't asserted (it's a race), only that precisely one of each occurs.
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      // The losing request gets the exact same error the non-concurrent
      // insufficient-pool case already used - no new error shape introduced.
      const rejection = rejected[0] as PromiseRejectedResult;
      expect(rejection.reason).toMatchObject({
        code: "FORBIDDEN",
        message: "Your company does not have enough credits.",
      });

      const rows = await db
        .select()
        .from(schema.corporateBookings)
        .where(eq(schema.corporateBookings.companyId, company.id));
      const booked = rows.filter((r) => r.status === "booked");
      expect(booked).toHaveLength(1);
      expect(booked[0].creditsUsed).toBe(1);

      const finalCompany = await db
        .select()
        .from(schema.companies)
        .where(eq(schema.companies.id, company.id))
        .get();
      // Exactly one decrement, floor never crossed, no double-spend.
      expect(finalCompany?.creditPoolBalance).toBe(0);
    },
  );
});

// Phase 2D CAPACITY CONCURRENCY FIX - corporate side.
//
// corporate-bookings.book uses the identical atomic-claim mechanism as the personal
// path (tests/bookings/concurrency.test.ts's capacity race) -
// `tryClaimCorporateBookedSlot` (services/booking-eligibility.ts), a single atomic
// `INSERT ... SELECT ... WHERE (live booked count) < capacity` statement in place of the
// old separate count-then-insert. Verified here directly for the corporate path, per the
// capacity-fix task's explicit instruction to verify both personal and corporate.
describe("concurrency: corporateBookings.book capacity race", () => {
  let db: TestDb;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it(
    "FIXED (Phase 2D): two different employees of the same company concurrently " +
      "booking the same class with capacity 1 result in exactly one confirmed " +
      "'booked' row - the loser is gracefully waitlisted (the existing full-capacity " +
      "behavior, not a new error), and the company pool is only charged once",
    async () => {
      const company = await makeCompany(db, { creditPoolBalance: 10 });
      const cls = await makeClass(db, { capacity: 1, creditCost: 1 });

      const employee1 = await makeUser(db);
      await linkCompanyMember(db, { userId: employee1.id, companyId: company.id });
      const employee2 = await makeUser(db);
      await linkCompanyMember(db, { userId: employee2.id, companyId: company.id });

      const results = await Promise.allSettled([
        callerAs(db, employee1).corporateBookings.book({ classId: cls.id }),
        callerAs(db, employee2).corporateBookings.book({ classId: cls.id }),
      ]);

      // Neither request errors - the loser is waitlisted, not rejected.
      expect(results[0].status).toBe("fulfilled");
      expect(results[1].status).toBe("fulfilled");

      const rows = await db
        .select()
        .from(schema.corporateBookings)
        .where(eq(schema.corporateBookings.classId, cls.id));
      const booked = rows.filter((r) => r.status === "booked");
      const waitlisted = rows.filter((r) => r.status === "waitlisted");

      expect(booked).toHaveLength(1);
      expect(waitlisted).toHaveLength(1);
      expect(booked[0].creditsUsed).toBe(1);
      expect(waitlisted[0].creditsUsed).toBe(0);

      const finalCompany = await db
        .select()
        .from(schema.companies)
        .where(eq(schema.companies.id, company.id))
        .get();
      // 10 - 1 = 9: the booked employee's cost was charged; the waitlisted employee's
      // reservation was correctly restored when their capacity claim came back empty.
      expect(finalCompany?.creditPoolBalance).toBe(9);
    },
  );
});
