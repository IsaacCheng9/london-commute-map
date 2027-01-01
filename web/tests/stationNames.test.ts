import { describe, expect, it } from "vitest";
import {
  buildLocalPlaces,
  matchLocalPlaces,
  type LocalPlace,
} from "../src/ui/search/places";

const STATIONS = [
  "Abbey Road",
  "Arena",
  "Baker Street",
  "Bank DLR",
  "Bankside Pier",
  "Battersea Power Station",
  "Bethnal Green",
  "Bethnal Green Rail",
  "Birkbeck",
  "Bond Street",
  "Canary Wharf (Elizabeth line)",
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
  "Leicester Square",
  "Milford (Surrey)",
  "Newington",
  "Old Street",
  "Oxford Circus",
  "Paddington",
  "Park Street",
  "Ravensbourne",
  "Sloane Square",
  "South Kensington",
  "St James Street",
  "St. Paul's",
  "Stratford",
  "Stratford International",
  "Tottenham Court Road",
  "Waterloo",
  "Wood Street",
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
    ["Farringdon train station", "Farringdon"],
    // These words tell two stations apart.
    ["Bethnal Green Rail station", "Bethnal Green Rail"],
    ["Canary Wharf DLR", "Canary Wharf DLR"],
    ["Bank DLR", "Bank DLR"],
    ["Bank DLR station", "Bank DLR"],
    ["Old St", "Old Street"],
    ["Leicester Sq", "Leicester Square"],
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
    // Dropping 'tube' leaves two that fit equally well.
    ["Bethnal Green tube", ["Bethnal Green", "Bethnal Green Rail"]],
    // Words that are only part of a name could be another place.
    ["Imperial", ["Imperial Wharf"]],
    ["Milford", ["Milford (Surrey)"]],
    ["Battersea Power Sta", ["Battersea Power Station"]],
    ["Banks", ["Bankside Pier", "Bank", "Bank DLR"]],
    ["Stratfor", ["Stratford", "Stratford International"]],
    ["Fa", ["Farringdon", "Mayfair"]],
    // One letter was missed, added, changed or swapped.
    ["Faringdon", ["Farringdon"]],
    ["Totenham Court Road", ["Tottenham Court Road", "Soho"]],
    ["Paddnigton", ["Paddington"]],
    ["Kenington", ["Kennington", "Kensington (Olympia)"]],
    // These are real streets.
    ["Barker Street", ["Baker Street"]],
    ["Boyd Street", ["Bond Street"]],
    // Another place is better known than the small station.
    ["Abbey Road", ["Abbey Road"]],
    ["Abby Road", ["Abbey Road"]],
    ["London Abbey Road", ["Abbey Road"]],
    ["Park Street", ["Park Street"]],
    ["Wood Stree", ["Wood Street"]],
    ["London Wood Street station", ["Wood Street"]],
    ["Arena", ["Arena"]],
    ["Birkbeck", ["Birkbeck"]],
    ["Newington", ["Newington"]],
    ["Ravensbourne", ["Ravensbourne"]],
    ["St James St", ["St James Street"]],
  ])("offers what '%s' could be without taking one", (typed, labels) => {
    expect(match(typed)).toEqual({ isClear: false, labels });
  });

  it.each(["Google", "25 Shoe Lane", "Pond Street", "tube", "   "])(
    "finds no station in '%s'",
    (typed) => expect(match(typed).labels).toEqual([]),
  );
});
