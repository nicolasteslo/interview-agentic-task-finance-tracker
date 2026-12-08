// @vitest-environment node
// Required: TanStack Start's import protection mocks server modules in jsdom (client) environment.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db, schema } from "../src/db/index.ts";
import {
  checkBudgetAlerts,
  createBudgetWithinLimit,
  getBudgetsWithSpending,
  monthKey,
  monthRange,
  runBudgetAlertSweep,
} from "../src/server/budgets.server.ts";
import { checkBudgetLimit } from "../src/server/billing.server.ts";
import { getCapturedEmails } from "../src/server/email.ts";

const userId = "budgets-test-user";
const email = `${userId}@example.com`;
const NOW = new Date("2026-12-15T12:00:00Z");

let txnSeq = 0;
const txn = (categoryId: string | null, amountMinor: number, date = "2026-12-10") =>
  db.insert(schema.transactions).values({
    id: `${userId}-txn-${txnSeq++}`,
    user_id: userId,
    account_id: `${userId}-acc`,
    date,
    amount_minor: amountMinor,
    category_id: categoryId,
  });

const budget = (id: string, categoryId: string, limitMinor: number) =>
  db.insert(schema.budgets).values({
    id,
    user_id: userId,
    category_id: categoryId,
    limit_minor: limitMinor,
  });

const cat = (id: string, parentId: string | null = null) =>
  db.insert(schema.categories).values({
    id,
    user_id: userId,
    name: id,
    parent_id: parentId,
  });

const alertsSent = () => getCapturedEmails(email).length;

describe("budgets", () => {
  beforeEach(async () => {
    await db.insert(schema.users).values({
      id: userId,
      username: userId,
      email,
      email_verified_at: new Date(),
      password_hash: "x",
    });
    await db.insert(schema.accounts).values({
      id: `${userId}-acc`,
      user_id: userId,
      name: "Main",
    });
    await cat("Groceries");
    await cat("Vegetables", "Groceries");
    await cat("Organic", "Vegetables");
    await cat("Fuel");
  });

  afterEach(async () => {
    await db.delete(schema.budgets).where(eq(schema.budgets.user_id, userId));
    await db.delete(schema.transactions).where(eq(schema.transactions.user_id, userId));
    await db.delete(schema.subscriptions).where(eq(schema.subscriptions.user_id, userId));
    await db.delete(schema.categories).where(eq(schema.categories.user_id, userId));
    await db.delete(schema.accounts).where(eq(schema.accounts.user_id, userId));
    await db.delete(schema.users).where(eq(schema.users.id, userId));
  });

  it("computes UTC month keys and ranges, including December rollover", () => {
    expect(monthKey(NOW)).toBe("2026-12");
    expect(monthRange(NOW)).toEqual({ start: "2026-12-01", end: "2027-01-01" });
  });

  it("rolls subcategory spending (any depth) into a parent budget", async () => {
    await budget("b-groc", "Groceries", 100_00);
    await txn("Groceries", -10_00);
    await txn("Vegetables", -20_00);
    await txn("Organic", -5_00);
    await txn("Fuel", -999_00); // other tree — ignored

    const [b] = await getBudgetsWithSpending(userId, db, NOW);
    expect(b.spentMinor).toBe(35_00);
    expect(b.remainingMinor).toBe(65_00);
    expect(b.isOver).toBe(false);
    expect(b.hasSubcategories).toBe(true);
  });

  it("counts nested budgets independently (child spend counts in both)", async () => {
    await budget("b-groc", "Groceries", 100_00);
    await budget("b-veg", "Vegetables", 15_00);
    await txn("Vegetables", -20_00);

    const byCat = Object.fromEntries(
      (await getBudgetsWithSpending(userId, db, NOW)).map((b) => [b.categoryId, b]),
    );
    expect(byCat.Groceries.spentMinor).toBe(20_00);
    expect(byCat.Vegetables.spentMinor).toBe(20_00);
    expect(byCat.Vegetables.isOver).toBe(true);
    expect(byCat.Vegetables.remainingMinor).toBe(-5_00);
  });

  it("ignores income and refunds — they never reduce spent", async () => {
    await budget("b-groc", "Groceries", 100_00);
    await txn("Groceries", -50_00);
    await txn("Groceries", 30_00); // refund
    const [b] = await getBudgetsWithSpending(userId, db, NOW);
    expect(b.spentMinor).toBe(50_00);
  });

  it("only counts the current month (resets monthly)", async () => {
    await budget("b-groc", "Groceries", 100_00);
    await txn("Groceries", -70_00, "2026-11-30");
    await txn("Groceries", -1_00, "2026-12-01");
    await txn("Groceries", -2_00, "2026-12-31");
    await txn("Groceries", -40_00, "2027-01-01");
    const [b] = await getBudgetsWithSpending(userId, db, NOW);
    expect(b.spentMinor).toBe(3_00);
  });

  it("is exactly at the limit without being over", async () => {
    await budget("b-groc", "Groceries", 50_00);
    await txn("Groceries", -50_00);
    const [b] = await getBudgetsWithSpending(userId, db, NOW);
    expect(b.isOver).toBe(false);
    expect(b.remainingMinor).toBe(0);
  });

  it("free plan allows 3 budgets, pro is unlimited", async () => {
    await budget("b1", "Groceries", 1);
    await budget("b2", "Vegetables", 1);
    expect((await checkBudgetLimit(userId, db)).allowed).toBe(true);
    await budget("b3", "Fuel", 1);
    const blocked = await checkBudgetLimit(userId, db);
    expect(blocked).toMatchObject({ allowed: false, code: "budget_limit_reached", limit: 3 });

    await db.insert(schema.subscriptions).values({ user_id: userId, plan: "pro", status: "active" });
    expect((await checkBudgetLimit(userId, db)).allowed).toBe(true);
  });

  it("concurrent creates can't exceed the free limit of 3", async () => {
    await cat("Rent");
    const categories = ["Groceries", "Vegetables", "Organic", "Fuel", "Rent"];
    const results = await Promise.all(
      categories.map((c) => createBudgetWithinLimit(userId, c, 100_00, db)),
    );
    expect(results.filter((r) => "success" in r)).toHaveLength(3);
    expect(results.filter((r) => "error" in r && r.code === "budget_limit_reached")).toHaveLength(2);
    const rows = await db.select().from(schema.budgets).where(eq(schema.budgets.user_id, userId));
    expect(rows).toHaveLength(3);
  });

  it("concurrent creates on pro all succeed; duplicates are rejected", async () => {
    await cat("Rent");
    await db.insert(schema.subscriptions).values({ user_id: userId, plan: "pro", status: "active" });
    const categories = ["Groceries", "Vegetables", "Organic", "Fuel", "Rent"];
    const results = await Promise.all(
      categories.map((c) => createBudgetWithinLimit(userId, c, 100_00, db)),
    );
    expect(results.every((r) => "success" in r)).toBe(true);

    expect(await createBudgetWithinLimit(userId, "Fuel", 1, db)).toMatchObject({
      code: "budget_exists",
    });
  });

  it("sends at most one over-budget email per budget per month", async () => {
    await budget("b-groc", "Groceries", 10_00);
    await txn("Vegetables", -5_00);
    const before = alertsSent();

    expect(await checkBudgetAlerts(userId, db, NOW)).toBe(0); // under
    await txn("Groceries", -6_00);
    expect(await checkBudgetAlerts(userId, db, NOW)).toBe(1); // goes over
    await txn("Groceries", -50_00);
    expect(await checkBudgetAlerts(userId, db, NOW)).toBe(0); // already alerted
    expect(await runBudgetAlertSweep(db, NOW)).toBe(0); // sweep too
    expect(alertsSent() - before).toBe(1);

    const last = getCapturedEmails(email).at(-1);
    expect(last?.subject).toContain("Groceries");
    expect(last?.text).toContain("Limit: 10.00");

    // Next month: new spending over the limit alerts again.
    await txn("Groceries", -20_00, "2027-01-05");
    expect(await checkBudgetAlerts(userId, db, new Date("2027-01-06T00:00:00Z"))).toBe(1);
  });

  it("concurrent checks still send only one email", async () => {
    await budget("b-groc", "Groceries", 10_00);
    await txn("Groceries", -20_00);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => checkBudgetAlerts(userId, db, NOW)),
    );
    expect(results.reduce((a, b) => a + b, 0)).toBe(1);
  });

  it("does not email (or burn the monthly alert) for unverified users", async () => {
    await db.update(schema.users).set({ email_verified_at: null }).where(eq(schema.users.id, userId));
    await budget("b-groc", "Groceries", 10_00);
    await txn("Groceries", -20_00);
    expect(await checkBudgetAlerts(userId, db, NOW)).toBe(0);

    await db.update(schema.users).set({ email_verified_at: new Date() }).where(eq(schema.users.id, userId));
    expect(await checkBudgetAlerts(userId, db, NOW)).toBe(1);
  });
});
