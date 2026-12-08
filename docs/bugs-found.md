# Pre-existing bugs found and fixed

Found while building and manually verifying [monthly budgets](budgets.md).
All three were present before the budgets work. Each one is reproduced by a
test that fails on the old code and passes with the fix.

## 1. Receipt purchases were recorded as income

**Symptom.** Scanning a receipt and saving it as a *new* transaction stored
it as money **in**: the list showed `+ 36.99`, the dashboard's Total Income
went up by 36.99 while Total Expenses stayed the same, and the purchase never
counted toward a budget.

**Root cause.** The whole app treats expenses as negative `amount_minor`
(dashboard aggregation, manual transaction form, budgets). The scan page sends
the receipt total as a positive number, and `saveReceiptAndLink` inserted it
unchanged. The same page already negated the total when *searching* for a
matching bank transaction (`amountMinor: -editedTotal`), so the two halves of
the flow disagreed. Linking a receipt to an existing transaction was not
affected (that row keeps its own amount).

**Fix.**
- `src/server/receipts.functions.ts`: store `-Math.abs(totalMinor)`.
- `drizzle/0005_fix_receipt_amount_sign.sql`: flips existing rows
  (`source = 'receipt' AND amount_minor > 0`). Only receipt-*created*
  transactions carry `source = 'receipt'`, and the `> 0` guard makes it
  idempotent.

**Tests.**
- `tests/receipt-amount-migration.test.ts`: the migration flips only
  positive receipt rows (not salary/refunds/already-negative rows) and is
  idempotent.
- `tests/e2e/receipts-scanning.spec.ts` → "a receipt saved as a new
  transaction is recorded as spending": shows `− 36.99` and counts toward a
  Groceries budget.

## 2. Receipt scan kept a stale "matching transaction"

**Symptom.** After a scan found a matching transaction, editing the receipt
date or total did not look for a new match. The page kept showing the old
match, and **saving linked the receipt to it**, i.e. to the wrong
transaction. (Hit during manual verification: changing the date to another
day still linked the receipt to a same-amount transaction from today.)

**Root cause.** The auto-match effect in `src/routes/_authed/receipts/scan.tsx`
only ran while there was no suggestion (`&& !transactionSuggestion`), and an
empty result never cleared `selectedExistingTransactionId`, the id that
saving actually uses.

**Fix.** Re-match whenever the scan result, date or total changes. Clear
the previous match up front, ignore responses for superseded inputs, and
disable Save while a match is loading.

**Test.** `tests/e2e/receipts-scanning.spec.ts` → "re-matches when the
receipt date changes and never links a stale match": match → change date →
no match → change back → match → change date → save creates a new
transaction and leaves the bank transaction unlinked.

## 3. Transaction dates displayed one day early west of UTC

**Symptom.** In any timezone behind UTC (the Americas), every transaction
date in the list showed the previous day: a transaction on `2025-01-15`
displayed as "Jan 14, 2025". This was also why
`transactions-list.spec.ts` "table displays transactions with correct
columns" failed on machines west of UTC (it passed in UTC CI).

**Root cause.** `formatTxDate` parsed the stored calendar date as UTC
midnight, then formatted it in the browser's local timezone.

**Fix.** Format in UTC too (`timeZone: "UTC"`). Stored values are calendar
dates / wall-clock times with no zone. The helper moved to `src/lib/utils.ts`
so it can be unit-tested.

**Tests.**
- `tests/unit/format-tx-date.test.ts`: same output in São Paulo, Los
  Angeles, UTC and Tokyo.
- `tests/e2e/transactions-list.spec.ts` → "Transaction dates west of UTC":
  runs the browser in `America/Sao_Paulo`, so it fails on the old code even
  in UTC CI.
