# Monthly category budgets

Implementation notes for [TASK.md](../TASK.md).

## Design

| Concern | Where | How |
|---|---|---|
| Storage | `budgets` table (`drizzle/0004_*.sql`) | One row per (user, category), unique index. Stores the limit only — never a "spent" amount. |
| Monthly reset | `budgets.server.ts` → `getBudgetsWithSpending` | Spent is computed from the current UTC calendar month's transactions on every read, so there is nothing to reset. |
| Spending only | same | Sums `-amount_minor` for rows with `amount_minor < 0`; income and refunds are ignored. |
| Parent includes subcategories | same | Walks the category tree (any depth) and adds descendants' spend. |
| Nested budgets | same | Independent: spend in Vegetables counts toward both a Vegetables and a Groceries budget. Matches the acceptance criterion literally; the UI marks parent budgets "includes subcategories". |
| Free: 3 / Pro: unlimited | `billing.server.ts` → `Entitlements.maxBudgets`, `checkBudgetLimit`; `budgets.server.ts` → `createBudgetWithinLimit` | The limit check and the insert run in one transaction holding a row lock on the user, so concurrent creates can't exceed the limit (without it, 5 parallel creates on Free all succeeded). After a downgrade existing budgets keep working; only creating new ones is blocked (same policy as accounts). |
| Pro upsell | Budgets page, Billing page | Budgets page shows "N of 3 budgets on the Free plan" and, at the limit, disables Add and links to Billing. Billing shows budget usage next to accounts and scans ("N of 3 budgets" / "N budgets (unlimited)"), and the plan blurbs mention unlimited budgets. |
| Over-budget email, max 1/budget/month | `checkBudgetAlerts` | Atomic claim: `UPDATE budgets SET last_alert_month = $month WHERE id = $id AND last_alert_month IS DISTINCT FROM $month RETURNING id` — only the caller that gets the row sends. Concurrent checks cannot double-send. |
| When alerts are checked | `triggerBudgetAlerts` + maintenance loop | Inline (fire-and-forget) after every transaction write path — create/update, CSV import, receipt save, rule apply, re-categorize, category delete with reassignment — and after creating a budget / changing a limit. The hourly maintenance loop runs `runBudgetAlertSweep` as a backstop for any path that's missed. |
| Compliance | `compliance.server.ts`, `categories.functions.ts` | Budgets are in the data export (`export.json` + `budgets.csv`) and removed on account deletion. Deleting a category deletes its budget(s). |

## Known gaps / trade-offs

- **Currency.** Spent sums all accounts regardless of currency (same as the
  dashboard). A user with PLN and EUR accounts gets a meaningless total.
  Budgets show no currency label. The dashboard (and receipt viewer) hard-code
  "PLN" whatever the account currency (`analytics_currency` in
  `messages/en.json`). Fix: a currency per budget (filter by account
  currency), or FX conversion.
- **Timezone.** Transactions carry plain calendar dates, but *which* month
  is "this month" is decided by the server's UTC clock (same convention as
  the AI scan quota). For a user in UTC-3, from 21:00 on the last day of the
  month the Budgets page already shows the new (empty) month, and the alert
  dedup key rolls over at the same moment. Fix: store a user timezone.
- **Lost alert on send failure.** The alert is claimed *before* sending so it
  can never be sent twice; if the email provider fails, that month's alert is
  lost (logged). Fix: an outbox table with retries.
- **Unverified emails** get no alert (we don't email addresses the user hasn't
  confirmed). The alert isn't consumed, so verifying later still yields one.
- **Receipt purchases** used to be stored as income and so never counted
  toward budgets. Fixed, along with two other pre-existing bugs; see
  [bugs-found.md](bugs-found.md).
- **Uncategorized spending** is not part of any budget.
- **Account limit has the same race** the budget limit had (check, then
  insert in `createAccount`). Out of scope here; the same
  `SELECT … FOR UPDATE` transaction pattern would fix it.
