import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { formatTxDate } from "../../src/lib/utils";

// Bug: transaction dates were formatted in the viewer's local timezone, so
// in any zone west of UTC every date displayed one day early ("2025-01-15"
// rendered as "Jan 14, 2025" in São Paulo). Node re-reads process.env.TZ on
// assignment, so the tests pin zones on both sides of UTC.

describe("formatTxDate", () => {
  const originalTz = process.env.TZ;
  afterAll(() => {
    process.env.TZ = originalTz;
  });

  for (const tz of ["America/Sao_Paulo", "America/Los_Angeles", "UTC", "Asia/Tokyo"]) {
    describe(`in ${tz}`, () => {
      beforeAll(() => {
        process.env.TZ = tz;
      });

      it("shows the stored calendar date unchanged", () => {
        expect(formatTxDate("2025-01-15")).toBe("Jan 15, 2025");
        expect(formatTxDate("2026-12-01")).toBe("Dec 1, 2026");
        expect(formatTxDate("2025-01-15T00:00:00")).toBe("Jan 15, 2025");
      });

      it("shows a stored wall-clock time unchanged", () => {
        expect(formatTxDate("2025-01-15T14:30:00")).toBe("Jan 15, 2025 14:30");
        expect(formatTxDate("2025-01-15T23:45:00")).toBe("Jan 15, 2025 23:45");
      });
    });
  }

  it("passes through empty and unparseable input", () => {
    expect(formatTxDate("")).toBe("");
    expect(formatTxDate("not-a-date")).toBe("not-a-date");
  });
});
