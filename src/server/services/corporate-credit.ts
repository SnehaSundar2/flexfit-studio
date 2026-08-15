import { and, eq, gte, sql } from "drizzle-orm";
import { companies, companyMembers, type Company } from "@/db/schema";

/**
 * The active company a member is linked to, if any. Corporate credits are a
 * shared pool per company (not a per-user balance) and have no "unlimited"
 * concept - unlike `personal-credit.ts`'s `UNLIMITED_CREDITS`, there is no
 * threshold anywhere in this module. That's a deliberate, already-
 * characterized difference (Phase 0/1), not an oversight - preserved as-is.
 *
 * Returns the company row directly (the router previously unwrapped this
 * itself from a raw join result via `companyRow.companies`; this function
 * did the same join privately before this extraction and was never
 * exported or tested on its own, so returning the already-unwrapped row is
 * a same-behavior simplification of an internal helper, not an observable
 * change - the router's error handling and messages are unchanged).
 */
export async function getCompanyForMember(
  db: typeof import("@/db").db,
  userId: number,
): Promise<Company | undefined> {
  const row = await db
    .select()
    .from(companyMembers)
    .innerJoin(companies, eq(companyMembers.companyId, companies.id))
    .where(and(eq(companyMembers.userId, userId), eq(companies.active, true)))
    .get();

  return row?.companies;
}

export type CompanyCreditCheckResult =
  | { ok: true; company: Company }
  | { ok: false; code: "FORBIDDEN"; reason: string };

/**
 * Does this member belong to an active company, and does its pool have
 * enough balance to cover `cost`? The two checks `corporate-bookings.book`
 * performed in sequence, bundled the same way `personal-credit.ts`'s
 * `checkSufficientCredits` bundles its own two checks - same order, same
 * codes (`FORBIDDEN` both times), same messages as before this extraction.
 * No "unlimited" branch - a plain balance comparison, unlike the personal
 * equivalent.
 *
 * A pure read - does not consume anything. Returns a domain result rather
 * than throwing (no tRPC dependency in this module); the router still
 * constructs the actual TRPCError.
 */
export async function checkSufficientCompanyCredits(
  db: typeof import("@/db").db,
  params: { userId: number; cost: number },
): Promise<CompanyCreditCheckResult> {
  const company = await getCompanyForMember(db, params.userId);
  if (!company) {
    return {
      ok: false,
      code: "FORBIDDEN",
      reason: "You are not linked to an active company.",
    };
  }

  if (company.creditPoolBalance < params.cost) {
    return { ok: false, code: "FORBIDDEN", reason: "Your company does not have enough credits." };
  }

  return { ok: true, company };
}

/**
 * PHASE 2D CREDIT-RACE FIX. Atomically reserves `cost` credits from a
 * company's shared pool for a newly-confirmed corporate booking, in a
 * single conditional UPDATE:
 *
 *   UPDATE companies SET creditPoolBalance = creditPoolBalance - :cost
 *   WHERE id = :companyId AND creditPoolBalance >= :cost
 *
 * This replaces the old `consumeCompanyCredit`, which read
 * `creditPoolBalance` into JS and later wrote back a JS-computed absolute
 * value - the exact non-atomic pattern behind the confirmed corporate
 * credit-pool race (two employees of the same company could both read the
 * same pre-decrement balance and both "succeed", with the pool only
 * reflecting one decrement). Unlike `reservePersonalCredit`, there is no
 * "unlimited" branch to skip - this always runs when called (the
 * `if (!isFull)` guard controlling whether it's called at all stays in the
 * router, matching the exact condition that existed before this fix).
 *
 * Returns `true` if a row was affected (credit successfully reserved),
 * `false` if not (the pool was already below `cost` at the moment of the
 * atomic update). The caller must treat `false` as "insufficient company
 * credits" and reject the booking with the same
 * `FORBIDDEN "Your company does not have enough credits."` error the
 * pre-atomic sufficiency check already used - no new error shape.
 */
export async function reserveCompanyCredit(
  db: typeof import("@/db").db,
  params: { companyId: number; cost: number },
): Promise<boolean> {
  const updated = await db
    .update(companies)
    .set({ creditPoolBalance: sql`${companies.creditPoolBalance} - ${params.cost}` })
    .where(
      and(
        eq(companies.id, params.companyId),
        gte(companies.creditPoolBalance, params.cost),
      ),
    )
    .returning();

  return updated.length > 0;
}

/**
 * Compensating restoration for `reserveCompanyCredit`: restores `amount`
 * credits previously reserved, for the case where the booking INSERT that
 * was supposed to follow a successful reservation fails for an unrelated
 * reason - so a company's pool never permanently loses credit to a
 * reservation whose booking never actually got created. New code
 * introduced by this fix, so it uses a proper atomic relative update
 * rather than a JS-computed one.
 */
export async function restoreCompanyCredit(
  db: typeof import("@/db").db,
  params: { companyId: number; amount: number },
): Promise<void> {
  await db
    .update(companies)
    .set({ creditPoolBalance: sql`${companies.creditPoolBalance} + ${params.amount}` })
    .where(eq(companies.id, params.companyId));
}

/**
 * Refunds `amount` credits to a company's pool on a free-window
 * cancellation. Matches `corporate-bookings.cancel`'s existing refund block
 * exactly: re-reads the company fresh (unlike `consumeCompanyCredit`, this
 * call site always re-fetched), and - unlike `refundPersonalCredit`, which
 * checks `ms.creditsRemaining < UNLIMITED_CREDITS` - has no such gate here,
 * since there is no unlimited concept for corporate pools. If the company
 * record no longer exists, this silently does nothing (no error) - the
 * exact behavior that existed before this extraction, preserved as-is.
 */
export async function refundCompanyCredit(
  db: typeof import("@/db").db,
  params: { companyId: number; amount: number },
): Promise<void> {
  const company = await db.select().from(companies).where(eq(companies.id, params.companyId)).get();

  if (company) {
    await db
      .update(companies)
      .set({ creditPoolBalance: company.creditPoolBalance + params.amount })
      .where(eq(companies.id, company.id));
  }
}

/**
 * Charges a promoted (waitlist -> booked) corporate booking's company pool
 * `cost` credits - ONLY IF the pool currently covers it
 * (`creditPoolBalance >= cost`), floored at zero if it does. This is the
 * already-characterized divergence from personal credit promotion (Phase
 * 1/2C): `chargePromotedMemberCredit` always decrements a personal
 * membership, floored at zero, regardless of whether the balance covers the
 * cost; this function leaves the company pool completely untouched if it
 * can't cover the cost, even though `promoteNextCorporateWaitlisted`
 * (services/waitlist.ts) has already marked the booking "booked" with
 * `creditsUsed` stamped to the full cost. Preserved exactly as it was -
 * NOT normalized to match the personal path's unconditional floor.
 */
export async function chargePromotedCompanyCredit(
  db: typeof import("@/db").db,
  params: { companyId: number; cost: number },
): Promise<void> {
  const company = await db.select().from(companies).where(eq(companies.id, params.companyId)).get();

  if (company && company.creditPoolBalance >= params.cost) {
    await db
      .update(companies)
      .set({ creditPoolBalance: Math.max(0, company.creditPoolBalance - params.cost) })
      .where(eq(companies.id, company.id));
  }
}
