import { sql } from "drizzle-orm";
import { bookings, corporateBookings } from "@/db/schema";

/**
 * PHASE 2D WAITLIST-RACE FIX.
 *
 * Finds the earliest-queued (by `bookedAt`) waitlisted booking for a class and marks it
 * "booked" at the class's credit cost, as a SINGLE atomic UPDATE rather than a SELECT
 * followed by a separate UPDATE:
 *
 *   UPDATE bookings SET status = 'booked', creditsUsed = :cost
 *   WHERE id = (
 *     SELECT id FROM bookings WHERE classId = :classId AND status = 'waitlisted'
 *     ORDER BY bookedAt ASC LIMIT 1
 *   )
 *   AND status = 'waitlisted'
 *
 * This closes the confirmed Phase 2C/2D waitlist-promotion race: two concurrent
 * cancellations used to both SELECT the same earliest waitlisted row before either had
 * updated it, and both would then "promote" it, each triggering its own downstream
 * credit charge - a double-claim of a single waitlisted booking. Folding selection and
 * claim into one statement, gated by `status = 'waitlisted'` on the row actually being
 * written, means a second concurrent attempt against the same booking finds nothing left
 * to match (the row already flipped to "booked") and gets `undefined` back - exactly the
 * same "nobody is waitlisted" result the pre-existing `if (next) {...}` guard in both
 * routers already handles, so no downstream credit-charge is ever attempted for a losing
 * request. Verified during Phase 2D planning: two concurrent claims against a class with
 * two waitlisted members each atomically claim a *different* row (the earliest, then the
 * next-earliest) - FIFO order holds under concurrency, not just sequentially.
 *
 * The outer `AND status = 'waitlisted'` is redundant with the subquery's own filter
 * within a single atomic statement (SQLite serializes the whole UPDATE, subquery
 * included), but is kept as a cheap, explicit safety condition rather than relying
 * solely on the subquery's result being trustworthy by implication.
 *
 * Personal and corporate are two separate, concretely-typed functions rather than one
 * generic - `.update(table).set(...)` doesn't type-check cleanly when generic over a
 * union of the two tables (confirmed directly during Phase 2D Step 2: a real compile
 * error, not a false positive), so each domain gets its own copy of this shape rather
 * than an unsafe forced generic, matching that step's precedent.
 *
 * Neither function touches membership/company-pool credit balances - the caller (see
 * bookings.ts / corporate-bookings.ts `cancel`) still performs that mutation itself,
 * completely unchanged by this fix, since personal and corporate promotion-credit policy
 * genuinely differ (personal always floors the decrement at zero; corporate only
 * decrements the pool if it currently covers the cost, otherwise leaves it untouched -
 * both characterized in Phase 1/2C and preserved exactly). Because `next` is now only
 * truthy for the one request that actually won the atomic claim, the previously-possible
 * double-credit-charge is closed as a direct consequence of this fix, with no change to
 * how or when the charge itself is applied.
 */

export async function promoteNextPersonalWaitlisted(
  db: typeof import("@/db").db,
  params: { classId: number; creditCost: number },
) {
  const [promoted] = await db
    .update(bookings)
    .set({ status: "booked", creditsUsed: params.creditCost })
    .where(
      sql`${bookings.id} = (
        SELECT ${bookings.id} FROM ${bookings}
        WHERE ${bookings.classId} = ${params.classId} AND ${bookings.status} = 'waitlisted'
        ORDER BY ${bookings.bookedAt} ASC
        LIMIT 1
      ) AND ${bookings.status} = 'waitlisted'`,
    )
    .returning();

  return promoted;
}

export async function promoteNextCorporateWaitlisted(
  db: typeof import("@/db").db,
  params: { classId: number; creditCost: number },
) {
  const [promoted] = await db
    .update(corporateBookings)
    .set({ status: "booked", creditsUsed: params.creditCost })
    .where(
      sql`${corporateBookings.id} = (
        SELECT ${corporateBookings.id} FROM ${corporateBookings}
        WHERE ${corporateBookings.classId} = ${params.classId} AND ${corporateBookings.status} = 'waitlisted'
        ORDER BY ${corporateBookings.bookedAt} ASC
        LIMIT 1
      ) AND ${corporateBookings.status} = 'waitlisted'`,
    )
    .returning();

  return promoted;
}
