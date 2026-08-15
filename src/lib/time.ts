/**
 * Hours between `now` and the given ISO timestamp. Positive when `iso` is in
 * the future, negative when it has already passed. Pure, no I/O - shared by
 * every booking/reschedule eligibility check that needs "how long until this
 * class starts" (personal bookings, corporate bookings, rescheduling).
 */
export function hoursUntil(iso: string, now = new Date()): number {
  return (new Date(iso).getTime() - now.getTime()) / 36e5;
}
