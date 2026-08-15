import * as schema from "@/db/schema";
import { hashPassword } from "@/lib/password";
import type { TestDb } from "./test-db";
import { FIXED_TODAY, daysFromFixedNow, hoursFromFixedNow } from "./time";

// Small counter so fixtures never collide on unique columns (users.email)
// across calls within a single test file, without forcing every test to
// invent its own unique strings.
let seq = 0;
function unique(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq}`;
}

export async function makeUser(
  db: TestDb,
  overrides: Partial<typeof schema.users.$inferInsert> & { password?: string } = {},
) {
  const { password, ...columnOverrides } = overrides;
  return db
    .insert(schema.users)
    .values({
      email: `${unique("member")}@example.com`,
      passwordHash: hashPassword(password ?? "password123"),
      name: "Test Member",
      phone: null,
      role: "member",
      active: true,
      ...columnOverrides,
    })
    .returning()
    .get();
}

export async function makePlan(
  db: TestDb,
  overrides: Partial<typeof schema.membershipPlans.$inferInsert> = {},
) {
  return db
    .insert(schema.membershipPlans)
    .values({
      name: "Test Plan",
      description: null,
      priceCents: 100000,
      durationDays: 30,
      classCredits: 10,
      active: true,
      ...overrides,
    })
    .returning()
    .get();
}

/** Active, non-expired membership by default (endDate in the future relative to FIXED_NOW). */
export async function makeMembership(
  db: TestDb,
  params: { userId: number; planId: number } & Partial<
    typeof schema.memberships.$inferInsert
  >,
) {
  return db
    .insert(schema.memberships)
    .values({
      startDate: FIXED_TODAY,
      endDate: daysFromFixedNow(30),
      creditsRemaining: 10,
      status: "active",
      ...params,
    })
    .returning()
    .get();
}

/** Upcoming, non-cancelled class by default (starts 48h from FIXED_NOW). */
export async function makeClass(
  db: TestDb,
  overrides: Partial<typeof schema.classes.$inferInsert> = {},
) {
  return db
    .insert(schema.classes)
    .values({
      name: "Test Class",
      description: null,
      trainerId: null,
      room: "Studio A",
      capacity: 10,
      startsAt: hoursFromFixedNow(48),
      durationMin: 60,
      creditCost: 1,
      cancelled: false,
      ...overrides,
    })
    .returning()
    .get();
}

export async function makeCompany(
  db: TestDb,
  overrides: Partial<typeof schema.companies.$inferInsert> = {},
) {
  return db
    .insert(schema.companies)
    .values({
      name: unique("Test Company"),
      contactEmail: `${unique("hr")}@example.com`,
      creditPoolBalance: 20,
      active: true,
      ...overrides,
    })
    .returning()
    .get();
}

export async function linkCompanyMember(
  db: TestDb,
  params: { userId: number; companyId: number },
) {
  return db.insert(schema.companyMembers).values(params).returning().get();
}

export async function makeTrainerAvailability(
  db: TestDb,
  params: { trainerId: number } & Partial<typeof schema.trainerAvailability.$inferInsert>,
) {
  return db
    .insert(schema.trainerAvailability)
    .values({
      dayOfWeek: 0,
      startTime: "06:00",
      endTime: "20:00",
      ...params,
    })
    .returning()
    .get();
}

export async function makePayment(
  db: TestDb,
  overrides: Partial<typeof schema.payments.$inferInsert> & { userId: number },
) {
  return db
    .insert(schema.payments)
    .values({
      amountCents: 100000,
      method: "card",
      status: "paid",
      reference: unique("PAY"),
      ...overrides,
    })
    .returning()
    .get();
}
