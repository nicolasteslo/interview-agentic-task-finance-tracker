import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, it } from "vitest";
import { runMigrations } from "#/db/migrate";

// Bug: receipt-created transactions were stored as positive amounts (income).
// Migration 0005 flips historical rows; this runs its SQL against rows in
// every relevant shape and checks only the broken ones change.

const migrationsFolder = join(process.cwd(), "drizzle");
const fixSql = readFileSync(
  join(migrationsFolder, "0005_fix_receipt_amount_sign.sql"),
  "utf8",
);

describe("migration 0005: receipt amount sign", () => {
  it("negates positive receipt transactions only, and is idempotent", async () => {
    const client = new PGlite();
    await runMigrations(drizzle(client), "pglite", migrationsFolder);

    await client.exec(`
      INSERT INTO users (id, username, password_hash) VALUES ('u', 'u', 'x');
      INSERT INTO accounts (id, user_id, name) VALUES ('a', 'u', 'Main');
      INSERT INTO transactions (id, user_id, account_id, date, amount_minor, source) VALUES
        ('receipt-broken', 'u', 'a', '2026-12-01', 3699, 'receipt'),
        ('receipt-ok',     'u', 'a', '2026-12-01', -1500, 'receipt'),
        ('salary',         'u', 'a', '2026-12-01', 950000, 'manual'),
        ('import-refund',  'u', 'a', '2026-12-01', 2000, 'import');
    `);

    const amounts = async () =>
      Object.fromEntries(
        (
          await client.query<{ id: string; amount_minor: number }>(
            "SELECT id, amount_minor FROM transactions ORDER BY id",
          )
        ).rows.map((r) => [r.id, r.amount_minor]),
      );

    await client.exec(fixSql);
    const expected = {
      "receipt-broken": -3699,
      "receipt-ok": -1500,
      salary: 950000,
      "import-refund": 2000,
    };
    expect(await amounts()).toEqual(expected);

    await client.exec(fixSql);
    expect(await amounts()).toEqual(expected);
  });
});
