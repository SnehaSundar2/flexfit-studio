import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { asc, eq } from "drizzle-orm";
import {
  corporateBookings,
  classes,
  companies,
  checkins,
  users,
} from "@/db/schema";
import { router, protectedProcedure, staffProcedure } from "../trpc";
import { hoursUntil } from "@/lib/time";
import {
  checkClassIsBookable,
  hasActiveBooking,
  isClassFull,
  tryClaimCorporateBookedSlot,
} from "../services/booking-eligibility";
import { promoteNextCorporateWaitlisted } from "../services/waitlist";
import {
  checkSufficientCompanyCredits,
  reserveCompanyCredit,
  restoreCompanyCredit,
  refundCompanyCredit,
  chargePromotedCompanyCredit,
} from "../services/corporate-credit";

/**
 * Corporate members may cancel free of charge up to this many hours before
 * the class starts. Cancelling later still frees the spot but forfeits the credit.
 */
export const CORPORATE_FREE_CANCELLATION_HOURS = 24;

export const corporateBookingsRouter = router({
  mine: protectedProcedure
    .input(z.object({ includePast: z.boolean().default(false) }).default({}))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select({
          id: corporateBookings.id,
          status: corporateBookings.status,
          creditsUsed: corporateBookings.creditsUsed,
          bookedAt: corporateBookings.bookedAt,
          classId: classes.id,
          className: classes.name,
          room: classes.room,
          startsAt: classes.startsAt,
          durationMin: classes.durationMin,
          cancelled: classes.cancelled,
          companyName: companies.name,
        })
        .from(corporateBookings)
        .innerJoin(classes, eq(corporateBookings.classId, classes.id))
        .innerJoin(companies, eq(corporateBookings.companyId, companies.id))
        .where(eq(corporateBookings.userId, ctx.user.id))
        .orderBy(asc(classes.startsAt));

      const now = new Date();
      return rows.filter((r) =>
        input.includePast ? true : new Date(r.startsAt) >= now,
      );
    }),

  book: protectedProcedure
    .input(z.object({ classId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const eligibility = await checkClassIsBookable(ctx.db, input.classId);
      if (!eligibility.ok) {
        throw new TRPCError({ code: eligibility.code, message: eligibility.reason });
      }
      const cls = eligibility.cls;

      const alreadyOnList = await hasActiveBooking(ctx.db, corporateBookings, {
        classId: cls.id,
        userId: ctx.user.id,
      });

      if (alreadyOnList) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "You are already on the list for this class.",
        });
      }

      const creditCheck = await checkSufficientCompanyCredits(ctx.db, {
        userId: ctx.user.id,
        cost: cls.creditCost,
      });
      if (!creditCheck.ok) {
        throw new TRPCError({ code: creditCheck.code, message: creditCheck.reason });
      }
      const { company } = creditCheck;

      // A non-atomic heuristic, same as before this fix: decides whether we even
      // attempt a confirmed spot. The atomic claim below is what actually enforces
      // capacity - this is only used to decide whether a credit reservation is
      // worth attempting up front.
      const isFull = await isClassFull(ctx.db, corporateBookings, {
        classId: cls.id,
        capacity: cls.capacity,
      });

      // Only a confirmed ("booked") spot actually spends pooled credit - waitlisted
      // corporate bookings never decrement, exactly as before.
      const needsReservation = !isFull;

      if (needsReservation) {
        const reserved = await reserveCompanyCredit(ctx.db, {
          companyId: company.id,
          cost: cls.creditCost,
        });
        if (!reserved) {
          // Another employee's concurrent booking reserved the last of the pool
          // between our sufficiency check and this atomic reservation attempt.
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Your company does not have enough credits.",
          });
        }
      }

      let creditRestored = false;
      const restoreReservedCreditIfNeeded = async () => {
        if (needsReservation && !creditRestored) {
          creditRestored = true;
          await restoreCompanyCredit(ctx.db, {
            companyId: company.id,
            amount: cls.creditCost,
          });
        }
      };

      try {
        if (!isFull) {
          // Atomically claim a confirmed spot only if capacity genuinely allows it
          // right now - this is the actual concurrency guard, not the heuristic above.
          const claimed = await tryClaimCorporateBookedSlot(ctx.db, {
            classId: cls.id,
            userId: ctx.user.id,
            companyId: company.id,
            capacity: cls.capacity,
            creditsUsed: cls.creditCost,
          });
          if (claimed) {
            return claimed;
          }

          // Capacity filled between our heuristic check and this atomic attempt - the
          // credit reserved above (if any) no longer applies to a confirmed spot, so
          // give it back before falling through to the waitlist, exactly like the
          // existing "full class" path would have if the heuristic had caught it.
          await restoreReservedCreditIfNeeded();
        }

        return await ctx.db
          .insert(corporateBookings)
          .values({
            classId: cls.id,
            userId: ctx.user.id,
            companyId: company.id,
            status: "waitlisted",
            creditsUsed: 0,
          })
          .returning()
          .get();
      } catch (err) {
        await restoreReservedCreditIfNeeded();
        throw err;
      }
    }),

  cancel: protectedProcedure
    .input(z.object({ bookingId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const row = await ctx.db
        .select({ booking: corporateBookings, cls: classes })
        .from(corporateBookings)
        .innerJoin(classes, eq(corporateBookings.classId, classes.id))
        .where(eq(corporateBookings.id, input.bookingId))
        .get();

      if (!row) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Booking not found." });
      }

      const isOwner = row.booking.userId === ctx.user.id;
      const isStaff = ctx.user.role === "admin" || ctx.user.role === "trainer";
      if (!isOwner && !isStaff) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "You cannot cancel this booking.",
        });
      }

      if (row.booking.status !== "booked" && row.booking.status !== "waitlisted") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This booking is no longer active.",
        });
      }

      const refundable =
        hoursUntil(row.cls.startsAt) >= CORPORATE_FREE_CANCELLATION_HOURS &&
        row.booking.creditsUsed > 0;

      await ctx.db
        .update(corporateBookings)
        .set({ status: "cancelled", cancelledAt: new Date().toISOString() })
        .where(eq(corporateBookings.id, row.booking.id));

      if (refundable) {
        await refundCompanyCredit(ctx.db, {
          companyId: row.booking.companyId,
          amount: row.booking.creditsUsed,
        });
      }

      // Freeing a confirmed spot promotes the member who has waited longest.
      if (row.booking.status === "booked") {
        const next = await promoteNextCorporateWaitlisted(ctx.db, {
          classId: row.cls.id,
          creditCost: row.cls.creditCost,
        });

        if (next) {
          await chargePromotedCompanyCredit(ctx.db, {
            companyId: next.companyId,
            cost: row.cls.creditCost,
          });
        }
      }

      return { ok: true, refunded: refundable };
    }),

  markAttended: staffProcedure
    .input(
      z.object({
        bookingId: z.number(),
        source: z.enum(["front_desk", "kiosk", "app"]).default("front_desk"),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const booking = await ctx.db
        .select()
        .from(corporateBookings)
        .where(eq(corporateBookings.id, input.bookingId))
        .get();

      if (!booking) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Booking not found." });
      }
      if (booking.status !== "booked") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Only confirmed bookings can be checked in.",
        });
      }

      await ctx.db
        .update(corporateBookings)
        .set({ status: "attended" })
        .where(eq(corporateBookings.id, booking.id));

      await ctx.db.insert(checkins).values({
        userId: booking.userId,
        bookingId: null,
      });

      return { ok: true };
    }),

  rosterFor: staffProcedure
    .input(z.object({ classId: z.number() }))
    .query(async ({ ctx, input }) => {
      const bookingRows = await ctx.db
        .select({
          bookingId: corporateBookings.id,
          status: corporateBookings.status,
          memberId: users.id,
          memberName: users.name,
          memberEmail: users.email,
          bookedAt: corporateBookings.bookedAt,
          companyName: companies.name,
        })
        .from(corporateBookings)
        .innerJoin(users, eq(corporateBookings.userId, users.id))
        .innerJoin(companies, eq(corporateBookings.companyId, companies.id))
        .where(eq(corporateBookings.classId, input.classId))
        .orderBy(asc(corporateBookings.bookedAt));

      return bookingRows;
    }),
});
