/**
 * Write who lives near an area, for its details and the comparison. Give the
 * Census's shares alone, without ranking them, as no mix of people is better.
 */
import type { PeopleKey, PeopleNearby } from "../app/people";

type Label = readonly [key: PeopleKey, label: string];

const LABELS: readonly Label[] = [
  ["under15", "Under 15"],
  ["twenties", "In their 20s"],
  ["thirtiesForties", "In their 30s and 40s"],
  ["over65", "65 or over"],
  ["children", "Homes with children"],
  ["privateRent", "Homes rented privately"],
];

/** Pair the figures up, as the comparison has little room for rows. */
export const PEOPLE_ROWS = [
  [
    "people-adults",
    "People in their 20s / 30s and 40s",
    ["twenties", "thirtiesForties"],
  ],
  ["people-others", "People under 15 / 65 or over", ["under15", "over65"]],
  [
    "people-homes",
    "Homes with children / rented privately",
    ["children", "privateRent"],
  ],
] as const satisfies readonly (readonly [
  metric: string,
  label: string,
  keys: readonly PeopleKey[],
])[];

const formatShare = (people: PeopleNearby, key: PeopleKey): string | null =>
  people[key] ? `${people[key].value}%` : null;

/** List each share that is known, in the same order for every area. */
export const listPeople = (
  people: PeopleNearby = {},
): readonly (readonly [key: PeopleKey, label: string, share: string])[] =>
  LABELS.flatMap(([key, label]) => {
    const share = formatShare(people, key);
    return share ? [[key, label, share] as const] : [];
  });

/** Write shares side by side, or return null if none of them is known. */
export function joinShares(
  people: PeopleNearby = {},
  keys: readonly PeopleKey[],
): string | null {
  const shares = keys.map((key) => formatShare(people, key));
  return shares.some(Boolean)
    ? shares.map((share) => share ?? "\u2014").join(" / ")
    : null;
}

/** Sum up every area with the same two figures, so that none is singled out. */
export function summarisePeople(people: PeopleNearby): string {
  const twenties = formatShare(people, "twenties");
  const children = formatShare(people, "children");
  return [
    twenties && `${twenties} in their 20s`,
    children && `${children} of homes with children`,
  ]
    .filter(Boolean)
    .join(" \u00b7 ");
}
