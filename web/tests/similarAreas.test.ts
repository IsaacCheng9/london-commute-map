import { gridPathCells, latLngToCell } from "h3-js";
import { describe, expect, it } from "vitest";
import {
  findSimilarAreas,
  type SimilarAreasOptions,
} from "../src/map/similarAreas";
import type { AreaFigures, HexCommuteCell } from "../src/worker/types";

interface Place {
  readonly station: string;
  readonly mins?: number | null;
  readonly rent?: number;
  readonly total?: number;
  readonly crime?: number;
  readonly green?: number;
  readonly noise?: number;
  /** How many hexagons around the station are like this. */
  readonly hexes?: number;
  readonly isUpTo?: boolean;
}

/** The area to match. Every other place starts out the same but cheaper. */
const HERE: Place = {
  station: "Surbiton",
  mins: 40,
  rent: 1500,
  total: 2000,
  crime: 100,
  green: 20,
  noise: 55,
  hexes: 1,
};
/** Hexagons in a line, so that each is further from the first. */
const LINE = gridPathCells(
  latLngToCell(51.39, -0.3, 9),
  latLngToCell(51.39, -0.1, 9),
);

/** Find what is similar to the first place, on a map of only these. */
function find(
  places: readonly Place[],
  options: Partial<SimilarAreasOptions> = {},
  here: Partial<Place> = {},
) {
  const all = [{ ...HERE, ...here }, ...places].flatMap((place, index) => {
    const cheaper = index === 0 ? {} : { rent: 1300 + index, total: 1800, hexes: 3 };
    const full = { ...HERE, ...cheaper, ...place };
    return Array.from({ length: full.hexes! }, () => full);
  });
  const cells = all.map(
    ({ station, mins, rent, crime }, index): HexCommuteCell => ({
      h3Index: LINE[index]!,
      scheduledMins: 1,
      p50Mins: 1,
      p90Mins: mins!,
      medianRentGbp: 0,
      medianRent1BedGbp: rent!,
      medianRent2BedGbp: rent! + 400,
      medianPriceKGbp: 0,
      crimeRatePer1k: crime!,
      nearestStationId: station,
      nearestStationName: station,
    }),
  );
  const ids = cells.map(({ h3Index }) => h3Index);
  const figures: AreaFigures = {
    h3Indexes: ids,
    noiseDb: Uint8Array.from(all, ({ noise }) => noise!),
    greenSpacePct: Uint8Array.from(all, ({ green }) => green!),
    schoolWalkMins: {},
  };
  return findSimilarAreas(cells, ids[0]!, {
    mode: "p90",
    maxCutoffMins: 60,
    maxRentGbp: 4000,
    rentBedrooms: "1bed",
    hasCrime: true,
    figures,
    totals: new Map(
      all.flatMap(({ total }, i) => (total! > 0 ? [[ids[i]!, total!]] : [])),
    ),
    upTo: new Set(ids.filter((_, i) => all[i]!.isUpTo)),
    ...options,
  });
}
const namesOf = (...args: Parameters<typeof find>) =>
  find(...args)!.areas.map(({ stationName }) => stationName);

describe("findSimilarAreas", () => {
  it.each<[string, Partial<Place>, Partial<Place>]>([
    ["commute", { mins: 45 }, { mins: 46 }],
    ["green space", { green: 16 }, { green: 15 }],
    ["noise", { noise: 57 }, { noise: 58 }],
    ["crime", { crime: 110 }, { crime: 111 }],
    ["saving", { total: 1950 }, { total: 1951 }],
  ])("allows a little less, but not much: %s", (_, enough, tooFar) => {
    expect(namesOf([{ station: "Hackney", ...enough }])).toEqual(["Hackney"]);
    expect(namesOf([{ station: "Hackney", ...tooFar }])).toEqual([]);
  });

  it("never matches a place on a figure that isn't known", () => {
    const unknown = [
      { mins: null },
      { green: 255 },
      { noise: 255 },
      { crime: 0 },
      { rent: 0 },
      { total: 0 },
    ];
    for (const gap of unknown) {
      expect(namesOf([{ station: "Hackney", ...gap }])).toEqual([]);
    }
    // Without a total here, the rents alone can still be compared.
    for (const gap of unknown.slice(0, -1)) {
      expect(find([{ station: "Hackney" }], {}, gap)).toBeNull();
    }
  });

  it("says how each place differs, when it is enough to notice", () => {
    const [same, better] = find([
      { station: "Hackney", total: 1700, rent: 1310 },
      { station: "Blackheath", total: 1844, mins: 30, green: 40, noise: 45 },
    ])!.areas;
    expect(same).toMatchObject({
      savingGbp: 300,
      rentSavingGbp: 190,
      extraMins: 0,
      hasMoreGreen: false,
      hasLessNoise: false,
    });
    expect(better).toMatchObject({
      savingGbp: 160,
      extraMins: -10,
      hasMoreGreen: true,
      hasLessNoise: true,
    });
  });

  it("counts fares, so that cheaper rent far out doesn't win alone", () => {
    const places = [
      { station: "Far out", rent: 900, total: 1990 },
      { station: "Hackney", rent: 1400, total: 1850 },
    ];
    expect(namesOf(places)).toEqual(["Hackney"]);
    // Compare rents if nothing better is known, and say so.
    const byRent = find(places, { totals: null })!;
    expect(byRent.usesTotals).toBe(false);
    expect(byRent.areas.map(({ savingGbp }) => savingGbp)).toEqual([600, 100]);
    expect(find(places, {}, { total: 0 })!.usesTotals).toBe(false);
  });

  it("marks savings that travel can change, and drops unclear ones", () => {
    const [there] = find([{ station: "Hackney", isUpTo: true }])!.areas;
    expect(there!.upTo).toBe("there");
    const mixed = [
      { station: "Hackney", isUpTo: true },
      { station: "Blackheath" },
    ];
    const { areas } = find(mixed, {}, { isUpTo: true })!;
    expect(areas.map(({ stationName }) => stationName)).toEqual(["Blackheath"]);
    expect(areas[0]!.upTo).toBe("here");
  });

  it("keeps to the reader's own limits", () => {
    const place = [{ station: "Hackney", mins: 42 }];
    expect(namesOf(place, { maxCutoffMins: 42 })).toEqual(["Hackney"]);
    expect(namesOf(place, { maxCutoffMins: 41 })).toEqual([]);
    expect(namesOf(place, { maxRentGbp: 1300 })).toEqual([]);
    expect(namesOf(place, { maxCrimePer1k: 80 })).toEqual([]);
    expect(namesOf(place, { allowedAreas: new Set() })).toEqual([]);
  });

  it("uses the chosen bedrooms and kind of day", () => {
    const place = [{ station: "Hackney", mins: 50 }];
    expect(namesOf(place)).toEqual([]);
    expect(namesOf(place, { mode: "p50" })).toEqual(["Hackney"]);
    expect(namesOf(place, { mode: "p50", maxRentGbp: 1500 })).toHaveLength(1);
    expect(
      namesOf(place, { mode: "p50", maxRentGbp: 1500, rentBedrooms: "2bed" }),
    ).toEqual([]);
  });

  it("leaves out its own station, and one lucky hexagon by another", () => {
    expect(namesOf([{ station: "Surbiton" }])).toEqual([]);
    expect(namesOf([{ station: "Hackney", hexes: 2 }])).toEqual([]);
    const [area] = find([
      { station: "Hackney", total: 1200, hexes: 2 },
      { station: "Hackney", total: 1900, mins: 44 },
      { station: "Hackney", total: 1900, mins: 38, hexes: 1 },
    ])!.areas;
    // Take what three of them save, and the quickest that saves it.
    expect(area).toMatchObject({ savingGbp: 100, extraMins: -2 });
  });

  it("lists one place for each district, then the nearest", () => {
    // A nearer place in a district already listed must not take its room, and
    // the nearest needn't save the most in its own.
    const places = [
      { station: "Second again", total: 1930, rent: 1200 },
      { station: "Nearest", total: 1940, rent: 1250 },
      { station: "Near", total: 1900 },
      { station: "Second", total: 1750, rent: 1200 },
      { station: "Same district", total: 1751, rent: 1200 },
      { station: "First", total: 1700, rent: 1100 },
      { station: "First again", total: 1710, rent: 1100 },
      { station: "Third", total: 1760, rent: 1250 },
    ];
    expect(namesOf(places)).toEqual(["First", "Second", "Nearest"]);
  });
});
