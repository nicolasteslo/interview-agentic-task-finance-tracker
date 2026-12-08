import { createServerFn } from "@tanstack/react-start";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "#/db";
import { checkBudgetLimit, getEntitlements } from "#/server/billing.server";
import {
  getBudgetsWithSpending,
  triggerBudgetAlerts,
} from "#/server/budgets.server";
import { requireUserId } from "#/server/session";

//
// Client-callable budgets surface. Aggregation and alert logic live in
// budgets.server.ts; plan gating in billing.server.ts.

// Positive, whole minor units, capped well below int4 max.
const limitMinorSchema = z.number().int().positive().max(1_000_000_000);

const createBudgetSchema = z.object({
  categoryId: z.string().min(1),
  limitMinor: limitMinorSchema,
});

const updateBudgetSchema = z.object({
  id: z.string().min(1),
  limitMinor: limitMinorSchema,
});

const deleteBudgetSchema = z.object({ id: z.string().min(1) });

export const getBudgets = createServerFn({ method: "GET" }).handler(
  async () => {
    const userId = await requireUserId();
    const [budgets, entitlements] = await Promise.all([
      getBudgetsWithSpending(userId),
      getEntitlements(userId),
    ]);
    return { budgets, maxBudgets: entitlements.maxBudgets };
  },
);

export const createBudget = createServerFn({ method: "POST" })
  .inputValidator(createBudgetSchema)
  .handler(async ({ data }) => {
    const userId = await requireUserId();

    const category = await db
      .select({ id: schema.categories.id })
      .from(schema.categories)
      .where(
        and(
          eq(schema.categories.id, data.categoryId),
          eq(schema.categories.user_id, userId),
        ),
      )
      .limit(1);
    if (category.length === 0) {
      return { error: "Category does not exist", code: "category_not_found" as const };
    }

    const limit = await checkBudgetLimit(userId);
    if (!limit.allowed) {
      return { error: limit.error, code: limit.code, limit: limit.limit };
    }

    // The unique (user_id, category_id) index is the real guard against
    // duplicates (incl. concurrent creates); onConflictDoNothing turns a
    // violation into an empty result instead of a 500.
    const id = crypto.randomUUID();
    const inserted = await db
      .insert(schema.budgets)
      .values({
        id,
        user_id: userId,
        category_id: data.categoryId,
        limit_minor: data.limitMinor,
      })
      .onConflictDoNothing()
      .returning({ id: schema.budgets.id });
    if (inserted.length === 0) {
      return {
        error: "This category already has a budget",
        code: "budget_exists" as const,
      };
    }

    // The category may already be over the new limit this month.
    triggerBudgetAlerts(userId);
    return { success: true as const, id };
  });

export const updateBudget = createServerFn({ method: "POST" })
  .inputValidator(updateBudgetSchema)
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const updated = await db
      .update(schema.budgets)
      .set({ limit_minor: data.limitMinor })
      .where(
        and(
          eq(schema.budgets.id, data.id),
          eq(schema.budgets.user_id, userId),
        ),
      )
      .returning({ id: schema.budgets.id });
    if (updated.length === 0) {
      return { error: "Budget not found", code: "budget_not_found" as const };
    }
    // Lowering the limit can push the budget over.
    triggerBudgetAlerts(userId);
    return { success: true as const };
  });

export const deleteBudget = createServerFn({ method: "POST" })
  .inputValidator(deleteBudgetSchema)
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const deleted = await db
      .delete(schema.budgets)
      .where(
        and(
          eq(schema.budgets.id, data.id),
          eq(schema.budgets.user_id, userId),
        ),
      )
      .returning({ id: schema.budgets.id });
    if (deleted.length === 0) {
      return { error: "Budget not found", code: "budget_not_found" as const };
    }
    return { success: true as const };
  });
