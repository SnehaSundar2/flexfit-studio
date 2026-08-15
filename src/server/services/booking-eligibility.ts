import { and, eq, inArray, sql } from "drizzle-orm";
import { classes, bookings, corporateBookings, type GymClass, type Booking, type CorporateBooking } from "@/db/schema";
import { hoursUntil } from "@/lib/time";

/**
 * Booking-eligibility checks shared between `bookings.book` (personal) and
 * `corporate-bookings.book` (corporate) - extracted verbatim from what were
 * two byte-identical copies of this logic, differing only in which booking
 * table they queried.
 *
 * Deliberately does NOT cover credit/company-pool sufficiency (that stays
 * in each router - the two domains' credit rules genuinely differ, see the
 * Phase 2D architectural plan) or waitlist promotion (a later step). This
 * module has no tRPC dependency: no Context, no TRPCError - each router
 * still throws its own errors using the codes/reasons returned here, the
 * same pattern `services/reschedule.ts` already established.
 */

export type ClassBookableResult =
  | { ok: true; cls: GymClass }
  | { ok: false; code: "NOT_FOUND" | "BAD_REQUEST"; reason: string };

/**
 * Looks up a class and checks it's currently bookable: exists, isn't
 * cancelled, and hasn't started yet - in that exact order. Identical in
 * both routers' `book`; doesn't reference either booking table at all, so
 * it needs no parameterization.
 */
export async function checkClassIsBookable(
  db: typeof import("@/db").db,
  classId: number,
): Promise<ClassBookableResult> {
  const cls = await db.select().from(classes).where(eq(classes.id, classId)).get();

  if (!cls) {
    return { ok: false, code: "NOT_FOUND", reason: "Class not found." };
  }
  if (cls.cancelled) {
    return { ok: false, code: "BAD_REQUEST", reason: "This class has been cancelled." };
  }
  if (hoursUntil(cls.startsAt) <= 0) {
    return { ok: false, code: "BAD_REQUEST", reason: "This class has already started." };
  }

  return { ok: true, cls };
}

/**
 * The personal and corporate booking tables are structurally identical for
 * the purposes of these two checks (same `classId`/`userId`/`status`
 * column shapes), and Drizzle's types hold up cleanly when generic over
 * them - verified directly: passing an unrelated table (e.g. `classes`) is
 * a compile error, not silently `any`. Kept generic rather than duplicated
 * into two near-identical functions per the Phase 2D plan's preference for
 * sharing logic where it's genuinely identical.
 */
type BookingTable = typeof bookings | typeof corporateBookings;

/**
 * Does this user already have an active (booked or waitlisted) entry for
 * this class? Identical query shape in both routers' `book`, differing
 * only in the table.
 */
export async function hasActiveBooking<T extends BookingTable>(
  db: typeof import("@/db").db,
  table: T,
  params: { classId: number; userId: number },
): Promise<boolean> {
  const existing = await db
    .select()
    .from(table)
    .where(
      and(
        eq(table.classId, params.classId),
        eq(table.userId, params.userId),
        inArray(table.status, ["booked", "waitlisted"]),
      ),
    )
    .get();

  return !!existing;
}

/**
 * Is this class currently at capacity - i.e. would a new booking have to be
 * waitlisted rather than confirmed? Identical query shape in both routers'
 * `book`, differing only in the table.
 */
export async function isClassFull<T extends BookingTable>(
  db: typeof import("@/db").db,
  table: T,
  params: { classId: number; capacity: number },
): Promise<boolean> {
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(table)
    .where(and(eq(table.classId, params.classId), eq(table.status, "booked")));

  return Number(count) >= params.capacity;
}

/**
 * PHASE 2D CAPACITY-RACE FIX.
 *
 * Unlike credits (a single mutable balance column), a class's remaining capacity is a
 * *derived* count over `bookings`/`corporateBookings` rows - there is no stored counter
 * column to atomically decrement, so the credit fix's "conditional UPDATE" pattern
 * doesn't directly apply. Instead, the read (current booked count) and the write (the
 * new booking row) are folded into a single atomic `INSERT ... SELECT ... WHERE`
 * statement:
 *
 *   INSERT INTO bookings (class_id, user_id, membership_id, status, credits_used)
 *   SELECT :classId, :userId, :membershipId, 'booked', :creditsUsed
 *   WHERE (SELECT COUNT(*) FROM bookings WHERE class_id = :classId AND status = 'booked')
 *         < :capacity
 *
 * SQLite executes the whole statement - including the count subquery - as one atomic
 * write, the same guarantee the credit fix relies on. If the WHERE clause's live count
 * check fails (capacity was already full at that exact moment), nothing is inserted and
 * `RETURNING` yields no row - verified directly against this project's real schema and
 * both a file-based and an in-memory ("\:memory:", matching this test suite) database,
 * 10/10 stable, before being written here.
 *
 * Returns the newly-created, fully-typed booking row (fetched by id after the raw insert,
 * since a raw `RETURNING` result is snake_cased and unmapped - not the shape the rest of
 * the app expects), or `undefined` if capacity was full and nothing was claimed. Callers
 * must fall back to inserting a `"waitlisted"` row themselves in that case (unchanged
 * from the existing waitlist-insert shape) - this function only ever creates a `"booked"`
 * row, never a waitlisted one, and never touches credit/company-pool balances itself.
 */
export async function tryClaimPersonalBookedSlot(
  db: typeof import("@/db").db,
  params: {
    classId: number;
    userId: number;
    membershipId: number;
    capacity: number;
    creditsUsed: number;
  },
): Promise<Booking | undefined> {
  const rows = await db.all<{ id: number }>(sql`
    INSERT INTO bookings (class_id, user_id, membership_id, status, credits_used)
    SELECT ${params.classId}, ${params.userId}, ${params.membershipId}, 'booked', ${params.creditsUsed}
    WHERE (
      SELECT COUNT(*) FROM ${bookings}
      WHERE ${bookings.classId} = ${params.classId} AND ${bookings.status} = 'booked'
    ) < ${params.capacity}
    RETURNING id
  `);

  const claimedId = rows[0]?.id;
  if (claimedId === undefined) {
    return undefined;
  }

  return db.select().from(bookings).where(eq(bookings.id, claimedId)).get();
}

/** Corporate equivalent of `tryClaimPersonalBookedSlot` - see that function's docs. */
export async function tryClaimCorporateBookedSlot(
  db: typeof import("@/db").db,
  params: {
    classId: number;
    userId: number;
    companyId: number;
    capacity: number;
    creditsUsed: number;
  },
): Promise<CorporateBooking | undefined> {
  const rows = await db.all<{ id: number }>(sql`
    INSERT INTO corporate_bookings (class_id, user_id, company_id, status, credits_used)
    SELECT ${params.classId}, ${params.userId}, ${params.companyId}, 'booked', ${params.creditsUsed}
    WHERE (
      SELECT COUNT(*) FROM ${corporateBookings}
      WHERE ${corporateBookings.classId} = ${params.classId} AND ${corporateBookings.status} = 'booked'
    ) < ${params.capacity}
    RETURNING id
  `);

  const claimedId = rows[0]?.id;
  if (claimedId === undefined) {
    return undefined;
  }

  return db.select().from(corporateBookings).where(eq(corporateBookings.id, claimedId)).get();
}
