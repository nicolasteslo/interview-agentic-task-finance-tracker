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
| Free: 3 / Pro: unlimited | `billing.server.ts` → `Entitlements.maxBudgets`, `checkBudgetLimit` | Same policy as accounts: after a downgrade existing budgets keep working, only creating new ones is blocked. UI shows usage and an upgrade link. |
| Over-budget email, max 1/budget/month | `checkBudgetAlerts` | Atomic claim: `UPDATE budgets SET last_alert_month = $month WHERE id = $id AND last_alert_month IS DISTINCT FROM $month RETURNING id` — only the caller that gets the row sends. Concurrent checks cannot double-send. |
| When alerts are checked | `triggerBudgetAlerts` + maintenance loop | Inline (fire-and-forget) after every transaction write path — create/update, CSV import, receipt save, rule apply, re-categorize, category delete with reassignment — and after creating a budget / changing a limit. The hourly maintenance loop runs `runBudgetAlertSweep` as a backstop for any path that's missed. |
| Compliance | `compliance.server.ts`, `categories.functions.ts` | Budgets are in the data export (`export.json` + `budgets.csv`) and removed on account deletion. Deleting a category deletes its budget(s). |

## Known gaps / trade-offs

- **Currency.** Spent sums all accounts regardless of currency (same as the
  dashboard). A user with PLN and EUR accounts gets a meaningless total.
  Fix: a currency per budget (filter by account currency), or FX conversion.
- **Timezone.** "This month" is the UTC calendar month (same convention as the
  AI scan quota). A user in UTC-5 spending on the evening of the 31st sees it
  in the next month's budget. Fix: store a user timezone.
- **Lost alert on send failure.** The alert is claimed *before* sending so it
  can never be sent twice; if the email provider fails, that month's alert is
  lost (logged). Fix: an outbox table with retries.
- **Unverified emails** get no alert (we don't email addresses the user hasn't
  confirmed). The alert isn't consumed, so verifying later still yields one.
- **Pre-existing: receipt transactions are stored as positive amounts**
  (`saveReceiptAndLink` inserts `+totalMinor`, while the rest of the app
  treats expenses as negative), so receipt purchases currently count as
  income and don't count toward budgets. Not changed here — fixing it
  changes existing dashboard numbers and needs a data migration.
- **Uncategorized spending** is not part of any budget.
