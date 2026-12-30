export const DEFAULT_OFFICE_DAYS = 5;
export const OFFICE_DAY_OPTIONS = [1, 2, 3, 4, 5] as const;

/** Read a number of office days, or return null unless it is 1 to 5. */
export function parseOfficeDays(raw: string | null): number | null {
  return OFFICE_DAY_OPTIONS.find((days) => String(days) === raw) ?? null;
}

export function formatOfficeDays(days: number): string {
  return `${days} ${days === 1 ? "day" : "days"} a week`;
}
