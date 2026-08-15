import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, sql } from "drizzle-orm";
import { bookings, classes, checkins, users } from "@/db/schema";
import { router, protectedProcedure, staffProcedure } from "../trpc";
import { hoursUntil } from "@/lib/time";
import {
  checkClassIsBookable,
  hasActiveBooking,
  isClassFull,
  tryClaimPersonalBookedSlot,
} from "../services/booking-eligibility";
import { promoteNextPersonalWaitlisted } from "../services/waitlist";
import {
  checkSufficientCredits,
  reservePersonalCredit,
  restorePersonalCredit,
  refundPersonalCredit,
  chargePromotedMemberCredit,
} from "../services/personal-credit";

export { UNLIMITED_CREDITS } from "../services/personal-credit";

/**
 * Members may cancel free of charge up to this many hours before the class
 * starts. Cancelling later still frees the spot but forfeits the credit.
 */
export const FREE_CANCELLATION_HOURS = 12;

export const bookingsRouter = router({
  mine: protectedProcedure
    .input(z.object({ includePast: z.boolean().default(false) }).default({}))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select({
          id: bookings.id,
          status: bookings.status,
          creditsUsed: bookings.creditsUsed,
          bookedAt: bookings.bookedAt,
          classId: classes.id,
          className: classes.name,
          room: classes.room,
          startsAt: classes.startsAt,
          durationMin: classes.durationMin,
          cancelled: classes.cancelled,
        })
        .from(bookings)
        .innerJoin(classes, eq(bookings.classId, classes.id))
        .where(eq(bookings.userId, ctx.user.id))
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

      const alreadyOnList = await hasActiveBooking(ctx.db, bookings, {
        classId: cls.id,
        userId: ctx.user.id,
      });

      if (alreadyOnList) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "You are already on the list for this class.",
        });
      }

      const creditCheck = await checkSufficientCredits(ctx.db, {
        userId: ctx.user.id,
        cost: cls.creditCost,
      });
      if (!creditCheck.ok) {
        throw new TRPCError({ code: creditCheck.code, message: creditCheck.reason });
      }
      const { membership, unlimited } = creditCheck;

      // A non-atomic heuristic, same as before this fix: decides whether we even
      // attempt a confirmed spot. The atomic claim below is what actually enforces
      // capacity - this is only used to decide whether a credit reservation is
      // worth attempting up front.
      const isFull = await isClassFull(ctx.db, bookings, {
        classId: cls.id,
        capacity: cls.capacity,
      });

      // Only a confirmed ("booked") spot on a finite plan actually spends a credit -
      // waitlisted bookings and unlimited plans never decrement, exactly as before.
      const needsReservation = !isFull && !unlimited;

      if (needsReservation) {
        const reserved = await reservePersonalCredit(ctx.db, {
          membershipId: membership.id,
          cost: cls.creditCost,
        });
        if (!reserved) {
          // Someone else's concurrent booking reserved the last of the balance
          // between our sufficiency check and this atomic reservation attempt.
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Not enough class credits remaining.",
          });
        }
      }

      let creditRestored = false;
      const restoreReservedCreditIfNeeded = async () => {
        if (needsReservation && !creditRestored) {
          creditRestored = true;
          await restorePersonalCredit(ctx.db, {
            membershipId: membership.id,
            amount: cls.creditCost,
          });
        }
      };

      try {
        if (!isFull) {
          // Atomically claim a confirmed spot only if capacity genuinely allows it
          // right now - this is the actual concurrency guard, not the heuristic above.
          const claimed = await tryClaimPersonalBookedSlot(ctx.db, {
            classId: cls.id,
            userId: ctx.user.id,
            membershipId: membership.id,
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
          .insert(bookings)
          .values({
            classId: cls.id,
            userId: ctx.user.id,
            membershipId: membership.id,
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
        .select({ booking: bookings, cls: classes })
        .from(bookings)
        .innerJoin(classes, eq(bookings.classId, classes.id))
        .where(eq(bookings.id, input.bookingId))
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
        hoursUntil(row.cls.startsAt) >= FREE_CANCELLATION_HOURS &&
        row.booking.creditsUsed > 0;

      await ctx.db
        .update(bookings)
        .set({ status: "cancelled", cancelledAt: new Date().toISOString() })
        .where(eq(bookings.id, row.booking.id));

      if (refundable && row.booking.membershipId) {
        await refundPersonalCredit(ctx.db, {
          membershipId: row.booking.membershipId,
          amount: row.booking.creditsUsed,
        });
      }

      // Freeing a confirmed spot promotes the member who has waited longest.
      if (row.booking.status === "booked") {
        const next = await promoteNextPersonalWaitlisted(ctx.db, {
          classId: row.cls.id,
          creditCost: row.cls.creditCost,
        });

        if (next) {
          if (next.membershipId) {
            await chargePromotedMemberCredit(ctx.db, {
              membershipId: next.membershipId,
              cost: row.cls.creditCost,
            });
          }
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
        .from(bookings)
        .where(eq(bookings.id, input.bookingId))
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
        .update(bookings)
        .set({ status: "attended" })
        .where(eq(bookings.id, booking.id));

      await ctx.db.insert(checkins).values({
        userId: booking.userId,
        bookingId: booking.id,
        source: input.source,
      });

      return { ok: true };
    }),

  rosterFor: staffProcedure
    .input(z.object({ classId: z.number() }))
    .query(async ({ ctx, input }) => {
      return ctx.db
        .select({
          bookingId: bookings.id,
          status: bookings.status,
          memberId: users.id,
          memberName: users.name,
          memberEmail: users.email,
          bookedAt: bookings.bookedAt,
        })
        .from(bookings)
        .innerJoin(users, eq(bookings.userId, users.id))
        .where(eq(bookings.classId, input.classId))
        .orderBy(asc(bookings.bookedAt));
    }),

  upcomingForMember: staffProcedure
    .input(z.object({ userId: z.number(), hoursAhead: z.number().default(2) }))
    .query(async ({ ctx, input }) => {
      const now = new Date().toISOString();
      const futureTime = new Date(Date.now() + input.hoursAhead * 60 * 60 * 1000).toISOString();

      return ctx.db
        .select({
          bookingId: bookings.id,
          bookingStatus: bookings.status,
          classId: classes.id,
          className: classes.name,
          room: classes.room,
          startsAt: classes.startsAt,
          durationMin: classes.durationMin,
          capacity: classes.capacity,
          trainerId: classes.trainerId,
          trainerName: users.name,
        })
        .from(bookings)
        .innerJoin(classes, eq(bookings.classId, classes.id))
        .leftJoin(users, eq(classes.trainerId, users.id))
        .where(
          and(
            eq(bookings.userId, input.userId),
            eq(bookings.status, "booked"),
            sql`${classes.startsAt} >= ${now}`,
            sql`${classes.startsAt} <= ${futureTime}`,
            eq(classes.cancelled, false),
          ),
        )
        .orderBy(classes.startsAt);
    }),

  checkinCountFor: staffProcedure
    .input(z.object({ classId: z.number() }))
    .query(async ({ ctx, input }) => {
      const [result] = await ctx.db
        .select({ count: sql<number>`count(*)` })
        .from(checkins)
        .innerJoin(bookings, eq(checkins.bookingId, bookings.id))
        .where(eq(bookings.classId, input.classId));

      return { count: Number(result?.count ?? 0) };
    }),

  waitlisted: protectedProcedure.query(async ({ ctx }) => {
    const waitlistedBookings = await ctx.db
      .select({
        bookingId: bookings.id,
        classId: classes.id,
        className: classes.name,
        room: classes.room,
        startsAt: classes.startsAt,
        durationMin: classes.durationMin,
        capacity: classes.capacity,
        bookedAt: bookings.bookedAt,
      })
      .from(bookings)
      .innerJoin(classes, eq(bookings.classId, classes.id))
      .where(
        and(
          eq(bookings.userId, ctx.user.id),
          eq(bookings.status, "waitlisted"),
        ),
      )
      .orderBy(asc(classes.startsAt));

    // For each waitlisted booking, calculate position in queue
    const result = await Promise.all(
      waitlistedBookings.map(async (wb) => {
        const [{ position }] = await ctx.db
          .select({ position: sql<number>`count(*)` })
          .from(bookings)
          .where(
            and(
              eq(bookings.classId, wb.classId),
              eq(bookings.status, "waitlisted"),
              sql`${bookings.bookedAt} < ${wb.bookedAt}`,
            ),
          );

        return {
          ...wb,
          position: Number(position) + 1, // +1 because we're counting those before us
        };
      }),
    );

    return result;
  }),
});

