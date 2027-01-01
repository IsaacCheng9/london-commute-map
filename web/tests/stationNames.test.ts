import { describe, expect, it } from "vitest";
import {
  buildLocalPlaces,
  matchLocalPlaces,
  type LocalPlace,
} from "../src/ui/search/places";

const STATIONS = [
  "Abbey Road",
  "Canary Wharf DLR",
  "Clapham Common",
  "Clapham Junction",
  "Elephant & Castle",
  "Farringdon",
  "Hammersmith (District and Piccadilly)",
  "Hammersmith (H&C and Circle Lines)",
  "Imperial Wharf",
  "Kennington",
  "Kensington (Olympia)",
  "Milford (Surrey)",
  "Oxford Circus",
  "Paddington",
  "Park Street",
  "South Kensington",
  "St. Paul's",
  "Stratford",
  "Stratford International",
  "Tottenham Court Road",
  "Waterloo",
];
const places: readonly LocalPlace[] = [
  ...buildLocalPlaces(),
  ...STATIONS.map((label) => ({
    id: `station:${label}`,
    label,
    lat: 51.5,
    lng: -0.1,
    source: "station" as const,
  })),
];
const match = (typed: string) => {
  const { places: found, isClear } = matchLocalPlaces(typed, places);
  return { isClear, labels: found.map(({ label }) => label) };
};

describe("matching what someone typed to a station", () => {
  it.each([
    ["farringdon station", "Farringdon"],
    ["Farringdon tube", "Farringdon"],
    ["Farringdo", "Farringdon"],
    ["Faringdon", "Farringdon"],
    ["Padington", "Paddington"],
    ["Totenham Court Road", "Tottenham Court Road"],
    ["Paddnigton", "Paddington"],
    ["Oxford Circ", "Oxford Circus"],
    ["Tottenham Ct Rd", "Tottenham Court Road"],
    ["Clapham Jct", "Clapham Junction"],
    ["Saint Pauls", "St. Paul's"],
    ["Elephant and Castle", "Elephant & Castle"],
    ["London Waterloo", "Waterloo"],
    ["Kings X", "King's Cross"],
    // The whole name wins over others that only start with it.
    ["Stratford", "Stratford"],
    ["Canary Wharf", "Canary Wharf"],
    // Mayfair and Soho use these stations, but the stations were named.
    ["Oxford Circus", "Oxford Circus"],
    ["Tottenham Court Road", "Tottenham Court Road"],
  ])("takes '%s' as %s", (typed, label) => {
    const { isClear, labels } = match(typed);
    expect(labels[0]).toBe(label);
    expect(isClear).toBe(true);
  });

  it.each([
    ["Clapham", ["Clapham Common", "Clapham Junction"]],
    [
      "Hammersmith",
      [
        "Hammersmith (District and Piccadilly)",
        "Hammersmith (H&C and Circle Lines)",
      ],
    ],
    // Whole words that are only part of a name could be another place.
    ["Imperial", ["Imperial Wharf"]],
    ["Milford", ["Milford (Surrey)"]],
    // One letter short of either.
    ["Kenington", ["Kennington", "Kensington (Olympia)"]],
    // The street is better known than the small stop.
    ["Abbey Road", ["Abbey Road"]],
    ["Park Street", ["Park Street"]],
    ["Fa", ["Farringdon", "Mayfair"]],
  ])("offers what '%s' could be without taking one", (typed, labels) => {
    expect(match(typed)).toEqual({ isClear: false, labels });
  });

  it.each(["Google", "25 Shoe Lane", "station", "   "])(
    "finds no station in '%s'",
    (typed) => expect(match(typed).labels).toEqual([]),
  );
});
