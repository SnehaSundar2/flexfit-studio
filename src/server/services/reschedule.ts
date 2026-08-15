import { and, eq, sql } from "drizzle-orm";
import { bookings, classes, type Booking, type GymClass } from "@/db/schema";
import { hoursUntil } from "@/lib/time";

/**
 * Members may reschedule free of charge up to this many hours before the
 * original class starts. This is more generous than cancellation policy.
 */
export const FREE_RESCHEDULE_HOURS = 4;

export type RescheduleValidation =
  | {
      ok: true;
      originalBooking: Booking;
      originalClass: GymClass;
      targetClass: GymClass;
      targetIsFull: boolean;
    }
  | {
      ok: false;
      code: "NOT_FOUND" | "FORBIDDEN" | "BAD_REQUEST" | "CONFLICT";
      reason: string;
    };

/**
 * The read-only validation pipeline shared by `reschedules.reschedule` (the
 * mutation that performs a reschedule) and `reschedules.validateReschedule`
 * (its read-only preview). Both need to agree, request for request, on
 * whether a given reschedule is currently allowed - this is the single
 * source of truth for that decision, extracted verbatim from what used to
 * be two near-identical copies of this logic.
 *
 * Performs no writes and has no side effects. Returns a discriminated
 * result rather than throwing so each caller can decide how to surface a
 * rejection: `reschedule` throws a TRPCError with the given code/reason,
 * `validateReschedule` returns `{ valid: false, reason }`.
 */
export async function resolveRescheduleTarget(
  db: typeof import("@/db").db,
  params: { fromBookingId: number; toClassId: number; userId: number },
): Promise<RescheduleValidation> {
  const originalRow = await db
    .select({ booking: bookings, cls: classes })
    .from(bookings)
    .innerJoin(classes, eq(bookings.classId, classes.id))
    .where(eq(bookings.id, params.fromBookingId))
    .get();

  if (!originalRow) {
    return { ok: false, code: "NOT_FOUND", reason: "Booking not found." };
  }

  const originalBooking = originalRow.booking;
  const originalClass = originalRow.cls;

  if (originalBooking.userId !== params.userId) {
    return {
      ok: false,
      code: "FORBIDDEN",
      reason: "You cannot reschedule this booking.",
    };
  }

  if (originalBooking.status !== "booked" && originalBooking.status !== "waitlisted") {
    return {
      ok: false,
      code: "BAD_REQUEST",
      reason: "This booking is no longer active.",
    };
  }

  const hoursBeforeOriginal = hoursUntil(originalClass.startsAt);
  if (hoursBeforeOriginal < FREE_RESCHEDULE_HOURS) {
    return {
      ok: false,
      code: "BAD_REQUEST",
      reason: `You can only reschedule up to ${FREE_RESCHEDULE_HOURS} hours before the class starts.`,
    };
  }

  const targetClass = await db
    .select()
    .from(classes)
    .where(eq(classes.id, params.toClassId))
    .get();

  if (!targetClass) {
    return { ok: false, code: "NOT_FOUND", reason: "Target class not found." };
  }

  if (targetClass.name !== originalClass.name) {
    return {
      ok: false,
      code: "BAD_REQUEST",
      reason: "You can only reschedule to a class with the same name.",
    };
  }

  if (targetClass.id === originalClass.id) {
    return {
      ok: false,
      code: "BAD_REQUEST",
      reason: "You are already booked for this class.",
    };
  }

  if (hoursUntil(targetClass.startsAt) <= 0) {
    return {
      ok: false,
      code: "BAD_REQUEST",
      reason: "This class has already started.",
    };
  }

  if (targetClass.cancelled) {
    return {
      ok: false,
      code: "BAD_REQUEST",
      reason: "This class has been cancelled.",
    };
  }

  const existingBooking = await db
    .select()
    .from(bookings)
    .where(
      and(
        eq(bookings.classId, targetClass.id),
        eq(bookings.userId, params.userId),
        sql`${bookings.status} in ('booked', 'waitlisted')`,
      ),
    )
    .get();

  if (existingBooking) {
    return {
      ok: false,
      code: "CONFLICT",
      reason: "You already have an active booking for this class.",
    };
  }

  const [{ count }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(bookings)
    .where(and(eq(bookings.classId, targetClass.id), eq(bookings.status, "booked")));

  const targetIsFull = Number(count) >= targetClass.capacity;

  return { ok: true, originalBooking, originalClass, targetClass, targetIsFull };
}
