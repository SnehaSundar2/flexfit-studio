import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as schema from "@/db/schema";
import { createTestDb, type TestDb } from "../helpers/test-db";
import { callerAs } from "../helpers/caller";
import { makeUser } from "../helpers/fixtures";
import { FIXED_NOW } from "../helpers/time";

// Category G: REVENUE - characterizes the payments.status = 'paid' filter shared by
// src/server/routers/admin.ts `stats`, `revenueByMonth` and `revenueByMethod`.

describe("revenue reporting", () => {
  let db: TestDb;
  let admin: Awaited<ReturnType<typeof makeUser>>;
  let member: Awaited<ReturnType<typeof makeUser>>;

  beforeEach(async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    db = await createTestDb();
    admin = await makeUser(db, { role: "admin" });
    member = await makeUser(db);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function payment(overrides: Partial<typeof schema.payments.$inferInsert> = {}) {
    return db
      .insert(schema.payments)
      .values({
        userId: member.id,
        amountCents: 10000,
        method: "card",
        status: "paid",
        ...overrides,
      })
      .returning()
      .get();
  }

  it("admin.stats.revenueCents sums only 'paid' payments", async () => {
    await payment({ amountCents: 10000, status: "paid" });
    await payment({ amountCents: 5000, status: "paid" });
    await payment({ amountCents: 7000, status: "pending" });
    await payment({ amountCents: 8000, status: "failed" });
    await payment({ amountCents: 9000, status: "refunded" });

    const stats = await callerAs(db, admin).admin.stats();
    expect(stats.revenueCents).toBe(15000);
    expect(stats.pendingPayments).toBe(1);
  });

  it("revenueByMonth includes paid payments and excludes refunded ones, grouped by createdAt month", async () => {
    await payment({ amountCents: 10000, status: "paid", createdAt: "2026-07-01 10:00:00" });
    await payment({ amountCents: 5000, status: "paid", createdAt: "2026-07-15 10:00:00" });
    await payment({ amountCents: 20000, status: "paid", createdAt: "2026-08-01 10:00:00" });
    await payment({ amountCents: 99999, status: "refunded", createdAt: "2026-08-02 10:00:00" });

    const rows = await callerAs(db, admin).admin.revenueByMonth();
    const byMonth = Object.fromEntries(rows.map((r) => [r.month, r.totalCents]));

    expect(byMonth["2026-07"]).toBe(15000);
    expect(byMonth["2026-08"]).toBe(20000);
  });

  it("revenueByMethod sums paid amounts and counts transactions per method, excluding refunded", async () => {
    await payment({ amountCents: 10000, status: "paid", method: "card" });
    await payment({ amountCents: 5000, status: "paid", method: "card" });
    await payment({ amountCents: 3000, status: "paid", method: "upi" });
    await payment({ amountCents: 99999, status: "refunded", method: "card" });

    const rows = await callerAs(db, admin).admin.revenueByMethod();
    const byMethod = Object.fromEntries(rows.map((r) => [r.method, r]));

    expect(byMethod.card).toEqual({ method: "card", totalCents: 15000, count: 2 });
    expect(byMethod.upi).toEqual({ method: "upi", totalCents: 3000, count: 1 });
    expect(byMethod.refunded).toBeUndefined();
  });

  it("refundCount counts only 'refunded' status payments", async () => {
    await payment({ status: "paid" });
    await payment({ status: "refunded" });
    await payment({ status: "refunded" });

    const result = await callerAs(db, admin).admin.refundCount();
    expect(result.count).toBe(2);
  });
});
