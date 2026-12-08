import type { ClassValue } from "clsx";
import { clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Formats a stored transaction date ("YYYY-MM-DD", or legacy
 * "YYYY-MM-DDTHH:mm:ss") for display: "May 8, 2026", plus " 14:30" when a
 * non-midnight time is present.
 *
 * Stored values are calendar dates / wall-clock times with no timezone, so
 * they're parsed as UTC *and formatted in UTC*. Formatting in the viewer's
 * local zone shifted every date one day earlier for users west of UTC.
 */
export function formatTxDate(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso + "Z");
  if (Number.isNaN(d.getTime())) return iso;
  const hasTime = iso.includes("T") && iso.slice(11) !== "00:00:00";
  const datePart = d.toLocaleDateString("en", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  if (!hasTime) return datePart;
  const timePart = d.toLocaleTimeString("en", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "UTC",
  });
  return `${datePart} ${timePart}`;
}
