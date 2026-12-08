import type { APIRequestContext } from "@playwright/test";
import { test, expect, type Page } from "./fixtures";

//
// Budgets: CRUD, spend rollup (parent includes subcategories, refunds
// ignored), over-budget state, the one-email-per-month alert, and the free
// plan limit. Every test gets its own seeded user (signedInUser fixture:
// default categories incl. Groceries → Vegetables, a "Main" account, and a
// verified <username>@example.com address), so the suite runs in parallel.

type CapturedEmail = { to: string; subject: string; text: string };

async function budgetEmails(request: APIRequestContext, to: string) {
  const res = await request.get(`/test-emails?to=${encodeURIComponent(to)}`);
  const { emails } = (await res.json()) as { emails: CapturedEmail[] };
  return emails.filter((e) => e.subject.includes("budget"));
}

/** Today as YYYY-MM-DD in UTC — always inside the server's budget month. */
const todayUtc = () => new Date().toISOString().slice(0, 10);

async function addBudget(page: Page, category: string, limit: string) {
  await page.getByRole("button", { name: "Add budget" }).click();
  const dialog = page.getByRole("dialog", { name: "Add budget" });
  await dialog.getByLabel("Category").selectOption({ label: category });
  await dialog.getByLabel("Monthly limit").fill(limit);
  await dialog.getByRole("button", { name: "Add budget" }).click();
}

async function addTransaction(
  page: Page,
  opts: { amount: string; category: string; description: string; isIncome?: boolean },
) {
  await page.goto("/transactions");
  await page.getByRole("banner").getByRole("button", { name: "Add Transaction" }).click();
  const modal = page.getByRole("dialog", { name: "New Transaction" });
  await modal.getByLabel("Date").fill(`${todayUtc()}T12:00`);
  await modal.getByLabel("Description").fill(opts.description);
  await modal.getByRole("spinbutton", { name: "Amount", exact: true }).fill(opts.amount);
  await modal.getByLabel("Account").selectOption({ index: 1 });
  await modal.getByLabel("Category").selectOption({ label: opts.category });
  if (opts.isIncome) await modal.getByLabel("Income").check();
  await modal.getByRole("button", { name: "Create Transaction" }).click();
  await expect(modal).toBeHidden();
}

const budgetRow = (page: Page, category: string) =>
  page.getByRole("group", { name: category, exact: true });

test.describe("Budgets", () => {
  test.beforeEach(async ({ page, signedInUser: _signedInUser }) => {
    await page.goto("/budgets");
  });

  test("is reachable from the sidebar and shows an empty state", async ({ page }) => {
    await page.goto("/dashboard");
    await page.getByRole("link", { name: "Budgets" }).click();
    await expect(page).toHaveURL("/budgets");
    await expect(page.getByRole("heading", { name: "Budgets", exact: true })).toBeVisible();
    await expect(page.getByText("No budgets yet")).toBeVisible();
    await expect(page.getByTestId("budget-usage")).toHaveText("0 of 3 budgets on the Free plan");
  });

  test("adds, edits and removes a budget", async ({ page }) => {
    await addBudget(page, "Transport / Fuel", "300");
    const row = budgetRow(page, "Fuel");
    await expect(row.getByTestId("budget-limit")).toHaveText("300.00");
    await expect(row.getByTestId("budget-spent")).toHaveText("0.00");
    await expect(row.getByTestId("budget-left")).toHaveText("300.00");

    // A category with a budget is no longer offered.
    await page.getByRole("button", { name: "Add budget" }).click();
    const dialog = page.getByRole("dialog", { name: "Add budget" });
    await expect(dialog.getByRole("option", { name: "Transport / Fuel" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await row.getByTestId("edit-budget").click();
    const edit = page.getByRole("dialog", { name: "Edit budget" });
    await expect(edit.getByLabel("Monthly limit")).toHaveValue("300");
    await edit.getByLabel("Monthly limit").fill("450,50");
    await edit.getByRole("button", { name: "Save Changes" }).click();
    await expect(row.getByTestId("budget-limit")).toHaveText("450.50");

    await row.getByTestId("delete-budget").click();
    await page.getByRole("alertdialog", { name: "Delete budget?" }).getByRole("button", { name: "Delete" }).click();
    await expect(row).toBeHidden();
    await expect(page.getByText("No budgets yet")).toBeVisible();
  });

  test("validates the form", async ({ page }) => {
    await page.getByRole("button", { name: "Add budget" }).click();
    const dialog = page.getByRole("dialog", { name: "Add budget" });
    await dialog.getByRole("button", { name: "Add budget" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Select a category.");

    await dialog.getByLabel("Category").selectOption({ label: "Groceries" });
    await dialog.getByLabel("Monthly limit").fill("0");
    await dialog.getByRole("button", { name: "Add budget" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Enter a limit greater than 0.");

    await dialog.getByLabel("Monthly limit").fill("abc");
    await dialog.getByRole("button", { name: "Add budget" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Enter a limit greater than 0.");
  });

  test("rolls up subcategory spend, ignores refunds, flags over budget and emails once", async ({
    page,
    signedInUser,
  }) => {
    const email = `${signedInUser.username}@example.com`;
    await addBudget(page, "Groceries", "100");
    await expect(budgetRow(page, "Groceries").getByText("includes subcategories")).toBeVisible();

    // Spend in a subcategory counts toward the parent.
    await addTransaction(page, { amount: "60", category: "— Vegetables", description: "Veg market" });
    // A refund (income) in the budgeted category doesn't reduce spent.
    await addTransaction(page, {
      amount: "50",
      category: "Groceries",
      description: "Refund",
      isIncome: true,
    });

    await page.goto("/budgets");
    const row = budgetRow(page, "Groceries");
    await expect(row.getByTestId("budget-spent")).toHaveText("60.00");
    await expect(row.getByTestId("budget-left")).toHaveText("40.00");
    await expect(row.getByText("Over budget")).toBeHidden();
    expect(await budgetEmails(page.request, email)).toHaveLength(0);

    // Going over: badge, negative remaining, one email.
    await addTransaction(page, { amount: "50", category: "Groceries", description: "Big shop" });
    await page.goto("/budgets");
    await expect(row.getByTestId("budget-spent")).toHaveText("110.00");
    await expect(row.getByTestId("budget-left")).toHaveText("10.00 over");
    await expect(row.getByText("Over budget")).toBeVisible();
    await expect.poll(async () => (await budgetEmails(page.request, email)).length).toBe(1);
    const [alert] = await budgetEmails(page.request, email);
    expect(alert.subject).toContain("Groceries");
    expect(alert.text).toContain("Limit: 100.00");

    // More spending the same month — and the hourly sweep — send nothing new.
    await addTransaction(page, { amount: "5", category: "— Vegetables", description: "Carrots" });
    await page.goto("/budgets");
    await expect(row.getByTestId("budget-spent")).toHaveText("115.00");
    await page.request.post("/test-run-sweep");
    expect(await budgetEmails(page.request, email)).toHaveLength(1);
  });

  test("lowering a limit below current spend triggers the alert", async ({ page, signedInUser }) => {
    const email = `${signedInUser.username}@example.com`;
    await addBudget(page, "Transport / Fuel", "500");
    await addTransaction(page, { amount: "200", category: "— Fuel", description: "Orlen" });
    await page.goto("/budgets");
    const row = budgetRow(page, "Fuel");
    await expect(row.getByTestId("budget-spent")).toHaveText("200.00");
    expect(await budgetEmails(page.request, email)).toHaveLength(0);

    await row.getByTestId("edit-budget").click();
    const edit = page.getByRole("dialog", { name: "Edit budget" });
    await edit.getByLabel("Monthly limit").fill("150");
    await edit.getByRole("button", { name: "Save Changes" }).click();
    await expect(row.getByText("Over budget")).toBeVisible();
    await expect.poll(async () => (await budgetEmails(page.request, email)).length).toBe(1);
  });

  test("free plan is limited to 3 budgets; pro is unlimited", async ({ page }) => {
    await addBudget(page, "Groceries", "100");
    await addBudget(page, "Transport / Fuel", "100");
    await addBudget(page, "Housing / Utilities", "100");
    await expect(page.getByTestId("budget-usage")).toContainText("3 of 3 budgets");
    await expect(page.getByRole("button", { name: "Add budget" })).toBeDisabled();
    await expect(page.getByRole("link", { name: "Upgrade to Pro for unlimited budgets" })).toHaveAttribute(
      "href",
      "/billing",
    );

    const res = await page.request.post("/test-set-plan?plan=pro");
    expect(res.ok()).toBe(true);
    await page.goto("/budgets");
    await expect(page.getByTestId("budget-usage")).toBeHidden();
    await addBudget(page, "Entertainment / Dining Out", "100");
    await expect(budgetRow(page, "Dining Out")).toBeVisible();
    await expect(page.getByTestId("budget-row")).toHaveCount(4);

    // Downgrade keeps existing budgets but blocks new ones.
    await page.request.post("/test-set-plan?plan=free&status=canceled");
    await page.goto("/budgets");
    await expect(page.getByTestId("budget-row")).toHaveCount(4);
    await expect(page.getByRole("button", { name: "Add budget" })).toBeDisabled();
  });

  test("deleting a category removes its budget", async ({ page }) => {
    await page.goto("/categories");
    await page.getByRole("button", { name: "Add Category" }).click();
    await page.getByLabel("Name").fill("Pets");
    await page.getByRole("button", { name: "Create Category" }).click();
    await expect(page.getByText("Pets")).toBeVisible();

    await page.goto("/budgets");
    await addBudget(page, "Pets", "80");
    await expect(budgetRow(page, "Pets")).toBeVisible();

    await page.goto("/categories");
    await page.getByRole("row").filter({ hasText: "Pets" }).getByRole("button", { name: "Delete" }).click();
    await page.getByRole("alertdialog", { name: "Delete Category" }).getByRole("button", { name: "Delete" }).click();
    await expect(page.locator("main").getByText("Pets")).toBeHidden();

    await page.goto("/budgets");
    await expect(page.getByText("No budgets yet")).toBeVisible();
  });
});
