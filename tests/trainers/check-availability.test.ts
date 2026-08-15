import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createTestDb, type TestDb } from "../helpers/test-db";
import { callerAs } from "../helpers/caller";
import { makeUser, makeClass, makeTrainerAvailability } from "../helpers/fixtures";
import { FIXED_NOW } from "../helpers/time";

// Phase 2B, Objective 2B: trainers.checkAvailability - characterizes
// src/server/routers/trainers.ts `checkAvailability`, not covered by any Phase 1 category.

const DAY_OF_WEEK = FIXED_NOW.getUTCDay(); // Saturday (6) for the fixed reference date

function isoAt(hourUTC: number, minuteUTC = 0) {
  const d = new Date(FIXED_NOW);
  d.setUTCHours(hourUTC, minuteUTC, 0, 0);
  return d.toISOString();
}

describe("trainers.checkAvailability", () => {
  let db: TestDb;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects a member (not staff) with FORBIDDEN", async () => {
    const member = await makeUser(db, { role: "member" });
    const trainer = await makeUser(db, { role: "trainer" });

    await expect(
      callerAs(db, member).trainers.checkAvailability({
        trainerId: trainer.id,
        startsAt: isoAt(10),
        durationMin: 60,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "Staff only." });
  });

  it("allows a trainer caller to check availability (not just admins)", async () => {
    const trainer = await makeUser(db, { role: "trainer" });
    await makeTrainerAvailability(db, {
      trainerId: trainer.id,
      dayOfWeek: DAY_OF_WEEK,
      startTime: "06:00",
      endTime: "20:00",
    });

    const result = await callerAs(db, trainer).trainers.checkAvailability({
      trainerId: trainer.id,
      startsAt: isoAt(10),
      durationMin: 60,
    });
    expect(result).toEqual({ available: true });
  });

  it(
    "a trainer caller can check ANY trainer's availability, not only their own - " +
      "no ownership restriction is enforced beyond being staff",
    async () => {
      const callingTrainer = await makeUser(db, { role: "trainer" });
      const otherTrainer = await makeUser(db, { role: "trainer" });
      await makeTrainerAvailability(db, {
        trainerId: otherTrainer.id,
        dayOfWeek: DAY_OF_WEEK,
        startTime: "06:00",
        endTime: "20:00",
      });

      const result = await callerAs(db, callingTrainer).trainers.checkAvailability({
        trainerId: otherTrainer.id,
        startsAt: isoAt(10),
        durationMin: 60,
      });
      expect(result).toEqual({ available: true });
    },
  );

  it("allows an admin caller to check availability", async () => {
    const admin = await makeUser(db, { role: "admin" });
    const trainer = await makeUser(db, { role: "trainer" });
    await makeTrainerAvailability(db, {
      trainerId: trainer.id,
      dayOfWeek: DAY_OF_WEEK,
      startTime: "06:00",
      endTime: "20:00",
    });

    const result = await callerAs(db, admin).trainers.checkAvailability({
      trainerId: trainer.id,
      startsAt: isoAt(10),
      durationMin: 60,
    });
    expect(result).toEqual({ available: true });
  });

  it("reports unavailable with a reason when no availability row exists for that day of week", async () => {
    const admin = await makeUser(db, { role: "admin" });
    const trainer = await makeUser(db, { role: "trainer" });
    // availability set for a different day only
    await makeTrainerAvailability(db, {
      trainerId: trainer.id,
      dayOfWeek: (DAY_OF_WEEK + 1) % 7,
      startTime: "06:00",
      endTime: "20:00",
    });

    const result = await callerAs(db, admin).trainers.checkAvailability({
      trainerId: trainer.id,
      startsAt: isoAt(10),
      durationMin: 60,
    });
    expect(result).toEqual({ available: false, reason: "No availability set for this day" });
  });

  it("reports unavailable with a reason when the requested time falls outside the day's availability window", async () => {
    const admin = await makeUser(db, { role: "admin" });
    const trainer = await makeUser(db, { role: "trainer" });
    await makeTrainerAvailability(db, {
      trainerId: trainer.id,
      dayOfWeek: DAY_OF_WEEK,
      startTime: "12:00",
      endTime: "20:00",
    });

    const result = await callerAs(db, admin).trainers.checkAvailability({
      trainerId: trainer.id,
      startsAt: isoAt(9), // starts before the 12:00 window opens
      durationMin: 60,
    });
    expect(result).toEqual({ available: false, reason: "Outside availability hours" });
  });

  it("reports unavailable with a reason when it overlaps an existing, non-cancelled class for that trainer", async () => {
    const admin = await makeUser(db, { role: "admin" });
    const trainer = await makeUser(db, { role: "trainer" });
    await makeTrainerAvailability(db, {
      trainerId: trainer.id,
      dayOfWeek: DAY_OF_WEEK,
      startTime: "06:00",
      endTime: "20:00",
    });
    await makeClass(db, {
      trainerId: trainer.id,
      startsAt: isoAt(10),
      durationMin: 60,
      cancelled: false,
    });

    const result = await callerAs(db, admin).trainers.checkAvailability({
      trainerId: trainer.id,
      startsAt: isoAt(10, 30), // overlaps the 10:00-11:00 class
      durationMin: 60,
    });
    expect(result).toEqual({
      available: false,
      reason: "Trainer already has a class at this time",
    });
  });

  it("a class scheduled back-to-back (new class starts exactly when the old one ends) is NOT a conflict", async () => {
    const admin = await makeUser(db, { role: "admin" });
    const trainer = await makeUser(db, { role: "trainer" });
    await makeTrainerAvailability(db, {
      trainerId: trainer.id,
      dayOfWeek: DAY_OF_WEEK,
      startTime: "06:00",
      endTime: "20:00",
    });
    await makeClass(db, { trainerId: trainer.id, startsAt: isoAt(10), durationMin: 60 });

    const result = await callerAs(db, admin).trainers.checkAvailability({
      trainerId: trainer.id,
      startsAt: isoAt(11), // starts exactly as the 10:00-11:00 class ends
      durationMin: 60,
    });
    expect(result).toEqual({ available: true });
  });

  it("a cancelled class at the same time is NOT treated as a conflict", async () => {
    const admin = await makeUser(db, { role: "admin" });
    const trainer = await makeUser(db, { role: "trainer" });
    await makeTrainerAvailability(db, {
      trainerId: trainer.id,
      dayOfWeek: DAY_OF_WEEK,
      startTime: "06:00",
      endTime: "20:00",
    });
    await makeClass(db, {
      trainerId: trainer.id,
      startsAt: isoAt(10),
      durationMin: 60,
      cancelled: true,
    });

    const result = await callerAs(db, admin).trainers.checkAvailability({
      trainerId: trainer.id,
      startsAt: isoAt(10),
      durationMin: 60,
    });
    expect(result).toEqual({ available: true });
  });
});
