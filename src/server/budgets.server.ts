import { and, eq, gte, isNotNull, lt, or, isNull, ne, sql } from "drizzle-orm";
import { db as defaultDb, schema } from "#/db";
import { formatMinor } from "#/lib/money";
import { checkBudgetLimit } from "#/server/billing.server";
import { m } from "#/paraglide/messages";
import { sendEmail } from "#/server/email";
import { getLogger } from "#/server/logger";

//
// Monthly category budgets: spend aggregation and over-budget alerts.
// Server-only — imported by budgets.functions.ts handlers, the transaction
// write paths (alert trigger) and the maintenance loop (alert backstop).
//
// Rules (TASK.md):
//   - "Spent" = expenses only (amount_minor < 0); income/refunds never reduce it.
//   - A parent budget includes spending in all descendant categories. A child
//     with its own budget counts toward both (nested budgets are independent).
//   - The month is the UTC calendar month (same convention as the AI quota),
//     so budgets reset on the 1st without any job.
//   - At most one over-budget email per budget per month, enforced by an
//     atomic claim on budgets.last_alert_month.
//
// Known gap: amounts are summed across accounts regardless of currency, the
// same as the dashboard does.

type Db = typeof defaultDb;

/** "YYYY-MM" of the UTC month containing `now` — the alert dedup key. */
export function monthKey(now: Date): string {
  return now.toISOString().slice(0, 7);
}

/** [first day of month, first day of next month) as ISO date strings,
 * matching the transactions.date column (a calendar date). */
export function monthRange(now: Date): { start: string; end: string } {
  const y = now.getUTCFullYear();
  const mo = now.getUTCMonth();
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return {
    start: iso(new Date(Date.UTC(y, mo, 1))),
    end: iso(new Date(Date.UTC(y, mo + 1, 1))),
  };
}

export interface BudgetWithSpending {
  id: string;
  categoryId: string;
  categoryName: string;
  categoryColor: string | null;
  /** True when spending of subcategories is rolled into this budget. */
  hasSubcategories: boolean;
  limitMinor: number;
  spentMinor: number;
  /** limit - spent; negative when over budget. */
  remainingMinor: number;
  isOver: boolean;
}

export async function getBudgetsWithSpending(
  userId: string,
  db: Db = defaultDb,
  now: Date = new Date(),
): Promise<BudgetWithSpending[]> {
  const budgets = await db
    .select()
    .from(schema.budgets)
    .where(eq(schema.budgets.user_id, userId));
  if (budgets.length === 0) return [];

  const { start, end } = monthRange(now);
  const [categories, spendRows] = await Promise.all([
    db
      .select({
        id: schema.categories.id,
        name: schema.categories.name,
        color: schema.categories.color,
        parent_id: schema.categories.parent_id,
      })
      .from(schema.categories)
      .where(eq(schema.categories.user_id, userId)),
    db
      .select({
        categoryId: schema.transactions.category_id,
        spent: sql<number>`SUM(-${schema.transactions.amount_minor})`.mapWith(
          Number,
        ),
      })
      .from(schema.transactions)
      .where(
        and(
          eq(schema.transactions.user_id, userId),
          lt(schema.transactions.amount_minor, 0),
          gte(schema.transactions.date, start),
          lt(schema.transactions.date, end),
          isNotNull(schema.transactions.category_id),
        ),
      )
      .groupBy(schema.transactions.category_id),
  ]);

  const spentByCategory = new Map(
    spendRows.map((r) => [r.categoryId as string, r.spent]),
  );
  const childrenOf = new Map<string, string[]>();
  for (const c of categories) {
    if (!c.parent_id) continue;
    childrenOf.set(c.parent_id, [...(childrenOf.get(c.parent_id) ?? []), c.id]);
  }
  const byId = new Map(categories.map((c) => [c.id, c]));

  /** Spend of a category plus all descendants. `seen` guards against a
   * malformed cycle (updateCategory prevents them, legacy data might not). */
  const subtreeSpent = (rootId: string): number => {
    let total = 0;
    const seen = new Set<string>();
    const stack = [rootId];
    while (stack.length > 0) {
      const id = stack.pop() as string;
      if (seen.has(id)) continue;
      seen.add(id);
      total += spentByCategory.get(id) ?? 0;
      stack.push(...(childrenOf.get(id) ?? []));
    }
    return total;
  };

  return budgets
    .map((b) => {
      const category = byId.get(b.category_id);
      const spentMinor = subtreeSpent(b.category_id);
      return {
        id: b.id,
        categoryId: b.category_id,
        categoryName: category?.name ?? "",
        categoryColor: category?.color ?? null,
        hasSubcategories: (childrenOf.get(b.category_id)?.length ?? 0) > 0,
        limitMinor: b.limit_minor,
        spentMinor,
        remainingMinor: b.limit_minor - spentMinor,
        isOver: spentMinor > b.limit_minor,
      };
    })
    .sort((a, b) => a.categoryName.localeCompare(b.categoryName));
}

export type CreateBudgetResult =
  | { success: true; id: string }
  | { error: string; code: "budget_limit_reached"; limit: number }
  | { error: string; code: "budget_exists" };

/**
 * Plan-limit check + insert as one atomic step. Without it, two concurrent
 * creates could both see "2 of 3" and both insert, exceeding the free limit.
 * The transaction takes a row lock on the user, so concurrent creates for the
 * same user run one after another (other users are unaffected). Assumes the
 * category was already verified to belong to the user.
 */
export async function createBudgetWithinLimit(
  userId: string,
  categoryId: string,
  limitMinor: number,
  db: Db = defaultDb,
): Promise<CreateBudgetResult> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT 1 FROM ${schema.users} WHERE ${schema.users.id} = ${userId} FOR UPDATE`,
    );
    // The transaction handle is query-compatible with the db handle.
    const limit = await checkBudgetLimit(userId, tx as unknown as Db);
    if (!limit.allowed) {
      return { error: limit.error, code: limit.code, limit: limit.limit };
    }
    // The unique (user_id, category_id) index guards duplicates;
    // onConflictDoNothing turns a violation into an empty result.
    const id = crypto.randomUUID();
    const inserted = await tx
      .insert(schema.budgets)
      .values({ id, user_id: userId, category_id: categoryId, limit_minor: limitMinor })
      .onConflictDoNothing()
      .returning({ id: schema.budgets.id });
    if (inserted.length === 0) {
      return { error: "This category already has a budget", code: "budget_exists" };
    }
    return { success: true, id };
  });
}

/**
 * Sends the over-budget email for every budget of `userId` that is over its
 * limit this month and hasn't been alerted yet this month. Returns the
 * number of emails sent.
 *
 * The claim (conditional UPDATE … RETURNING) happens before sending, so
 * concurrent checks can never both send; the trade-off is that a failed
 * send is not retried that month. Users without a verified email are
 * skipped without claiming, so verifying later still yields an alert.
 */
export async function checkBudgetAlerts(
  userId: string,
  db: Db = defaultDb,
  now: Date = new Date(),
): Promise<number> {
  const [user] = await db
    .select({
      email: schema.users.email,
      verifiedAt: schema.users.email_verified_at,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  if (!user?.email || !user.verifiedAt) return 0;

  const month = monthKey(now);
  const over = (await getBudgetsWithSpending(userId, db, now)).filter(
    (b) => b.isOver,
  );
  let sent = 0;
  for (const budget of over) {
    const claimed = await db
      .update(schema.budgets)
      .set({ last_alert_month: month })
      .where(
        and(
          eq(schema.budgets.id, budget.id),
          or(
            isNull(schema.budgets.last_alert_month),
            ne(schema.budgets.last_alert_month, month),
          ),
        ),
      )
      .returning({ id: schema.budgets.id });
    if (claimed.length === 0) continue;

    await sendEmail({
      to: user.email,
      subject: m.email_budget_over_subject({ category: budget.categoryName }),
      text: m.email_budget_over_body({
        category: budget.categoryName,
        spent: formatMinor(budget.spentMinor),
        limit: formatMinor(budget.limitMinor),
        over: formatMinor(-budget.remainingMinor),
        month,
      }),
    });
    sent++;
  }
  return sent;
}

/** Fire-and-forget alert check for transaction write paths: never delays or
 * fails the user's request. */
export function triggerBudgetAlerts(userId: string): void {
  void checkBudgetAlerts(userId).catch((error) =>
    getLogger().error({ err: error, userId }, "budget alert check failed"),
  );
}

/** Hourly backstop (maintenance loop): catches any write path that doesn't
 * call triggerBudgetAlerts. Idempotent thanks to the last_alert_month claim. */
export async function runBudgetAlertSweep(
  db: Db = defaultDb,
  now: Date = new Date(),
): Promise<number> {
  const users = await db
    .selectDistinct({ userId: schema.budgets.user_id })
    .from(schema.budgets);
  let sent = 0;
  for (const { userId } of users) {
    try {
      sent += await checkBudgetAlerts(userId, db, now);
    } catch (error) {
      getLogger().error({ err: error, userId }, "budget alert sweep failed");
    }
  }
  return sent;
}
