import { and, desc, eq, gte, sql } from "drizzle-orm";
import { memberships, type Membership } from "@/db/schema";

/**
 * Plans with this many credits are treated as unlimited and never decrement.
 * Moved here from `bookings.ts` (re-exported from there for backward
 * compatibility with the existing `@/server/routers/bookings` import path
 * used by `tests/bookings/booking.test.ts`), the same pattern
 * `FREE_RESCHEDULE_HOURS` already established in Phase 2A.
 */
export const UNLIMITED_CREDITS = 999;

export function isUnlimited(membership: Membership): boolean {
  return membership.creditsRemaining >= UNLIMITED_CREDITS;
}

/**
 * The member's current active (non-expired) membership, if any - the same
 * lookup `bookings.book` already performed as `activeMembershipFor` before
 * this extraction. `reschedules.ts` has its own separate, currently-unused
 * copy of an identical helper; not touched here - out of this step's scope
 * (extracting only from `bookings.ts`, per the Phase 2D plan).
 */
export async function getActiveMembership(
  db: typeof import("@/db").db,
  userId: number,
): Promise<Membership | undefined> {
  const today = new Date().toISOString().slice(0, 10);
  return db
    .select()
    .from(memberships)
    .where(
      and(
        eq(memberships.userId, userId),
        eq(memberships.status, "active"),
        sql`${memberships.endDate} >= ${today}`,
      ),
    )
    .orderBy(desc(memberships.endDate))
    .get();
}

export type CreditCheckResult =
  | { ok: true; membership: Membership; unlimited: boolean }
  | { ok: false; code: "FORBIDDEN"; reason: string };

/**
 * Does this member have an active membership with enough credits to cover
 * `cost` (or an unlimited plan)? The two checks `bookings.book` performs
 * before creating a booking, bundled the same way `resolveRescheduleTarget`
 * bundles its checks - same order, same codes, same messages as before this
 * extraction:
 *   1. an active membership must exist
 *   2. it must be unlimited, or have enough credits remaining
 *
 * A pure read - does not consume anything. Returns a domain result rather
 * than throwing, so the router keeps constructing the actual TRPCError
 * (this module has no tRPC dependency).
 */
export async function checkSufficientCredits(
  db: typeof import("@/db").db,
  params: { userId: number; cost: number },
): Promise<CreditCheckResult> {
  const membership = await getActiveMembership(db, params.userId);
  if (!membership) {
    return {
      ok: false,
      code: "FORBIDDEN",
      reason: "An active membership is required to book classes.",
    };
  }

  const unlimited = isUnlimited(membership);
  if (!unlimited && membership.creditsRemaining < params.cost) {
    return { ok: false, code: "FORBIDDEN", reason: "Not enough class credits remaining." };
  }

  return { ok: true, membership, unlimited };
}

/**
 * PHASE 2D CREDIT-RACE FIX. Atomically reserves `cost` credits from a
 * FINITE (non-unlimited) membership for a newly-confirmed booking, in a
 * single conditional UPDATE:
 *
 *   UPDATE memberships SET creditsRemaining = creditsRemaining - :cost
 *   WHERE id = :membershipId AND creditsRemaining >= :cost
 *
 * This replaces the old `consumePersonalCredit`, which read
 * `creditsRemaining` into JS and later wrote back a JS-computed absolute
 * value - the exact non-atomic pattern behind the confirmed Phase 2C/2D
 * credit race (two concurrent bookings could both read the same
 * pre-decrement balance and both "succeed", with the stored balance only
 * reflecting one of them). Making the check-and-decrement one SQL
 * statement, conditioned on the very column being written, closes that
 * race: SQLite serializes concurrent writes to the same row, so a second
 * concurrent call can never act on a stale balance the way the old
 * read-then-write could - confirmed against this exact pattern during
 * Phase 2D planning (see documents/testing.md).
 *
 * Returns `true` if a row was affected (credit successfully reserved),
 * `false` if not (the balance was already below `cost` at the moment of
 * the atomic update - either because it genuinely was insufficient, or
 * because a concurrent request reserved the last of it first). The caller
 * must treat `false` as "insufficient credits" and reject the booking with
 * the same `FORBIDDEN "Not enough class credits remaining."` error the
 * pre-atomic sufficiency check already used - no new error shape.
 *
 * NEVER call this for an unlimited membership: callers must check
 * `unlimited` (from `checkSufficientCredits`) and skip this function
 * entirely in that case, preserving the "unlimited plans never decrement"
 * rule exactly as before.
 */
export async function reservePersonalCredit(
  db: typeof import("@/db").db,
  params: { membershipId: number; cost: number },
): Promise<boolean> {
  const updated = await db
    .update(memberships)
    .set({ creditsRemaining: sql`${memberships.creditsRemaining} - ${params.cost}` })
    .where(
      and(
        eq(memberships.id, params.membershipId),
        gte(memberships.creditsRemaining, params.cost),
      ),
    )
    .returning();

  return updated.length > 0;
}

/**
 * Compensating restoration for `reservePersonalCredit`: restores `amount`
 * credits previously reserved, for the case where the booking INSERT that
 * was supposed to follow a successful reservation fails for an unrelated
 * reason (e.g. a transient DB error) - so a credit is never permanently
 * lost to a reservation whose booking never actually got created. New code
 * introduced by this fix (no prior behavior to preserve), so it uses a
 * proper atomic relative update rather than a JS-computed one.
 */
export async function restorePersonalCredit(
  db: typeof import("@/db").db,
  params: { membershipId: number; amount: number },
): Promise<void> {
  await db
    .update(memberships)
    .set({ creditsRemaining: sql`${memberships.creditsRemaining} + ${params.amount}` })
    .where(eq(memberships.id, params.membershipId));
}

/**
 * Refunds `amount` credits to a membership on a free-window cancellation.
 * Matches `bookings.cancel`'s existing refund block exactly: re-reads the
 * membership fresh (unlike `consumePersonalCredit`, this call site always
 * re-fetched rather than reusing an in-scope value - preserved as-is, not
 * homogenized with the other functions here), skips unlimited plans, and
 * performs no atomicity beyond what existed before this extraction.
 */
export async function refundPersonalCredit(
  db: typeof import("@/db").db,
  params: { membershipId: number; amount: number },
): Promise<void> {
  const ms = await db
    .select()
    .from(memberships)
    .where(eq(memberships.id, params.membershipId))
    .get();

  if (ms && ms.creditsRemaining < UNLIMITED_CREDITS) {
    await db
      .update(memberships)
      .set({ creditsRemaining: ms.creditsRemaining + params.amount })
      .where(eq(memberships.id, ms.id));
  }
}

/**
 * Charges a promoted (waitlist -> booked) member's membership `cost`
 * credits, floored at zero. Matches `bookings.cancel`'s existing
 * promotion-credit block exactly: re-reads the membership fresh (same
 * reasoning as `refundPersonalCredit`), skips unlimited plans, and floors
 * at zero rather than allowing a negative balance - preserved exactly,
 * including the fact that this is a *different* value shape than
 * `consumePersonalCredit`'s plain subtraction.
 */
export async function chargePromotedMemberCredit(
  db: typeof import("@/db").db,
  params: { membershipId: number; cost: number },
): Promise<void> {
  const ms = await db
    .select()
    .from(memberships)
    .where(eq(memberships.id, params.membershipId))
    .get();

  if (ms && ms.creditsRemaining < UNLIMITED_CREDITS) {
    await db
      .update(memberships)
      .set({ creditsRemaining: Math.max(0, ms.creditsRemaining - params.cost) })
      .where(eq(memberships.id, ms.id));
  }
}
