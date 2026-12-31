/** Write what is near an area, for its details and the comparison. */
import type { NeighbourhoodSummary, PlaceKey } from "../worker/types";
import { notes } from "./figureInfo";

/** A place, its name on the page, and the minutes there or null for none. */
export type NearbyWalk = readonly [
  key: PlaceKey,
  label: string,
  mins: number | null | undefined,
];

/**
 * List the walks to the nearest shops. Older data doesn't tell supermarkets
 * from small shops, so it only says 'Shop'.
 */
export const listShops = ({
  supermarketWalkMins,
  convenienceWalkMins,
}: NeighbourhoodSummary): readonly NearbyWalk[] =>
  convenienceWalkMins === undefined
    ? [["shop", "Shop", supermarketWalkMins]]
    : [
        // Newer data looks for both, so a missing one is over 5 km away.
        ["shop", "Supermarket", supermarketWalkMins ?? null],
        ["convenience", "Convenience store", convenienceWalkMins],
      ];

export const getAmenitiesNote = (
  area: NeighbourhoodSummary,
  drives: boolean,
): string =>
  notes.amenities +
  (area.convenienceWalkMins === undefined ? "" : notes.shops) +
  (drives ? notes.driving : "");

/**
 * Round a count of 10 or more to the nearest 5, or 50 from 100, as the map
 * misses some places and an exact number would seem too sure.
 */
export function roundCount(count: number): number {
  const step = count < 10 ? 1 : count < 100 ? 5 : 50;
  return Math.round(count / step) * step;
}

/** Leave out 30 Mbps where at least this share can get it, as most can. */
const NEARLY_EVERYONE_PCT = 95;

/** List the share of homes that can get each speed, fastest first. */
export function listBroadband({
  gigabitPct,
  broadband100Pct,
  broadband30Pct,
}: NeighbourhoodSummary): readonly (readonly [speed: string, pct: string])[] {
  // The same share as 100 Mbps would add nothing.
  const lacks30 =
    (broadband30Pct ?? 100) < NEARLY_EVERYONE_PCT &&
    broadband30Pct !== broadband100Pct;
  const shares = [
    ["Gigabit", gigabitPct],
    ["100 Mbps", broadband100Pct],
    ["30 Mbps", lacks30 ? broadband30Pct : null],
  ] as const;
  return shares.flatMap(([speed, pct]) =>
    pct === null || pct === undefined ? [] : [[speed, `${pct}%`] as const],
  );
}

/** Write each share, naming both speeds once where they have the same one. */
export function describeSpeeds(area: NeighbourhoodSummary): readonly string[] {
  const speeds = new Map<string, string>();
  for (const [speed, pct] of listBroadband(area)) {
    const faster = speeds.get(pct);
    speeds.set(pct, faster ? `${faster} and ${speed}` : speed);
  }
  return [...speeds].map(([pct, names]) => `${names} ${pct}`);
}

/** Write the typical download speed, or null if it isn't known. */
export const formatMedianSpeed = ({
  medianDownloadMbps = 0,
}: NeighbourhoodSummary): string | null =>
  medianDownloadMbps > 0
    ? `${medianDownloadMbps.toLocaleString("en-GB")} Mbps median`
    : null;

export const getBroadbandNote = (area: NeighbourhoodSummary): string =>
  (area.broadband100Pct === undefined ? notes.broadband : notes.speeds) +
  (formatMedianSpeed(area) ? notes.median : "");
