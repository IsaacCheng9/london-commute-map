/** Put crime figures into words. */
import type { CrimeSummary } from "../worker/types";

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** Turn a 1 to 100 rank, where 100 is the most crime, into a comparison. */
export function formatCrimeRank(rank: number): string {
  return rank > 1
    ? `Above ${rank - 1}% of London`
    : "Lowest 1% in London";
}

/** Say which months the figures cover, if that is known. */
export function formatCrimePeriod(
  crime: CrimeSummary,
  demo: boolean,
): string | null {
  if (demo) {
    return "Illustrative";
  }
  if (crime.monthsCovered < 1 || crime.latestYearMonth <= 0) {
    return null;
  }
  const year = Math.floor(crime.latestYearMonth / 12);
  const monthLabel = SHORT_MONTHS[crime.latestYearMonth % 12];
  if (!monthLabel) {
    return null;
  }
  return `${crime.monthsCovered} months to ${monthLabel} ${year}`;
}
