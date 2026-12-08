-- Receipt-created transactions were stored with a positive amount (the
-- receipt total), so purchases counted as income on the dashboard and never
-- counted toward budgets. Expenses are negative everywhere else; flip the
-- historical rows. source = 'receipt' is only set on transactions created
-- from a receipt (linking a receipt to an existing transaction keeps that
-- transaction's own source), and the amount > 0 guard makes this idempotent.
UPDATE "transactions" SET "amount_minor" = -"amount_minor" WHERE "source" = 'receipt' AND "amount_minor" > 0;
