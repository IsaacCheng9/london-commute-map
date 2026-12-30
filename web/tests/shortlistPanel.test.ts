// @vitest-environment jsdom
import { cellToLatLng, latLngToCell } from "h3-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ShortlistPanel,
  buildTopAreasShortlist,
  type ShortlistArea,
  type ShortlistPanelViewState,
} from "../src/ui/shortlistPanel";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import {
  getOfficeHub,
  hubToPinInput,
  type HexCommuteCell,
} from "../src/worker/types";

function makeCell(
  lat: number,
  lon: number,
  overrides: Partial<HexCommuteCell> = {},
): HexCommuteCell {
  return {
    h3Index: latLngToCell(lat, lon, 9),
    scheduledMins: 30,
    p50Mins: 34,
    p90Mins: 40,
    satLateMins: 52,
    medianRentGbp: 2100,
    medianRent1BedGbp: 1750,
    medianRent2BedGbp: 2300,
    medianRent3BedGbp: 2950,
    medianPriceKGbp: 480,
    bestStationId: "station_default",
    bestStationName: "Default Station",
    walkMins: 6,
    ...overrides,
  };
}

function makeViewState(
  overrides: Partial<ShortlistPanelViewState> = {},
): ShortlistPanelViewState {
  return {
    cells: [],
    mode: "p90",
    maxCutoffMins: 60,
    maxRentGbp: null,
    rentBedrooms: "1bed",
    coupleMode: false,
    loading: false,
    selectedHexId: null,
    inspectorOpen: false,
    ...overrides,
  };
}

describe("buildTopAreasShortlist", () => {
  it("deduplicates adjacent hexes per station and picks the best representative hex for rent sort", () => {
    const expensiveNear = makeCell(51.558, 0.068, {
      bestStationId: "ilford",
      bestStationName: "Ilford",
      p90Mins: 36,
      walkMins: 3,
      medianRent1BedGbp: 1650,
    });
    const cheapLongerWalk = makeCell(51.561, 0.072, {
      bestStationId: "ilford",
      bestStationName: "Ilford",
      p90Mins: 42,
      walkMins: 9,
      medianRent1BedGbp: 1450,
    });
    const cheapShorterCommute = makeCell(51.559, 0.071, {
      bestStationId: "ilford",
      bestStationName: "Ilford",
      p90Mins: 39,
      walkMins: 7,
      medianRent1BedGbp: 1450,
    });
    const cheapShorterWalk = makeCell(51.56, 0.069, {
      bestStationId: "ilford",
      bestStationName: "Ilford",
      p90Mins: 39,
      walkMins: 5,
      medianRent1BedGbp: 1450,
    });
    const unpricedSameStation = makeCell(51.557, 0.067, {
      bestStationId: "ilford",
      bestStationName: "Ilford",
      p90Mins: 32,
      walkMins: 2,
      medianRent1BedGbp: 0,
    });

    const result = buildTopAreasShortlist(
      [
        expensiveNear,
        cheapLongerWalk,
        cheapShorterCommute,
        cheapShorterWalk,
        unpricedSameStation,
      ],
      {
        mode: "p90",
        maxCutoffMins: 60,
        maxRentGbp: null,
        rentBedrooms: "1bed",
        sortBy: "rent",
      },
    );

    expect(result).toHaveLength(1);
    const [picked] = result;
    expect(picked).toBeDefined();
    expect(picked!.hexId).toBe(cheapShorterWalk.h3Index);
    expect(picked!.stationId).toBe("ilford");
    expect(picked!.stationName).toBe("Ilford");
    expect(picked!.rentGbp).toBe(1450);
    expect(picked!.activeMins).toBe(39);
    expect(picked!.walkMins).toBe(5);
    const [expectedLat, expectedLon] = cellToLatLng(cheapShorterWalk.h3Index);
    expect(picked!.lat).toBeCloseTo(expectedLat, 6);
    expect(picked!.lon).toBeCloseTo(expectedLon, 6);
  });

  it("picks the shortest commute hex per station for commute sort and breaks ties by lowest non-zero rent then walkMins", () => {
    const fastUnpriced = makeCell(51.539, 0.081, {
      bestStationId: "barking",
      bestStationName: "Barking",
      p90Mins: 32,
      walkMins: 2,
      medianRent1BedGbp: 0,
    });
    const fastPricedLongWalk = makeCell(51.541, 0.083, {
      bestStationId: "barking",
      bestStationName: "Barking",
      p90Mins: 32,
      walkMins: 7,
      medianRent1BedGbp: 1400,
    });
    const fastPricedShortWalk = makeCell(51.54, 0.082, {
      bestStationId: "barking",
      bestStationName: "Barking",
      p90Mins: 32,
      walkMins: 4,
      medianRent1BedGbp: 1400,
    });
    const slowerCheaper = makeCell(51.542, 0.084, {
      bestStationId: "barking",
      bestStationName: "Barking",
      p90Mins: 38,
      walkMins: 9,
      medianRent1BedGbp: 1250,
    });

    const result = buildTopAreasShortlist(
      [fastUnpriced, fastPricedLongWalk, fastPricedShortWalk, slowerCheaper],
      {
        mode: "p90",
        maxCutoffMins: 60,
        maxRentGbp: null,
        rentBedrooms: "1bed",
        sortBy: "commute",
      },
    );

    expect(result).toHaveLength(1);
    expect(result[0]!.hexId).toBe(fastPricedShortWalk.h3Index);
    expect(result[0]!.activeMins).toBe(32);
    expect(result[0]!.rentGbp).toBe(1400);
    expect(result[0]!.walkMins).toBe(4);
  });

  it("ranks cheapest vs fastest across stations with exact tie-breaking", () => {
    const cells: HexCommuteCell[] = [
      makeCell(51.588, -0.02, {
        bestStationId: "walthamstow",
        bestStationName: "Walthamstow Central",
        p90Mins: 30,
        medianRent1BedGbp: 1600,
      }),
      makeCell(51.539, 0.081, {
        bestStationId: "barking",
        bestStationName: "Barking",
        p90Mins: 42,
        medianRent1BedGbp: 1400,
      }),
      makeCell(51.541, -0.004, {
        bestStationId: "stratford",
        bestStationName: "Stratford",
        p90Mins: 26,
        medianRent1BedGbp: 1950,
      }),
      makeCell(51.564, -0.106, {
        bestStationId: "finsbury_park",
        bestStationName: "Finsbury Park",
        p90Mins: 26,
        medianRent1BedGbp: 1850,
      }),
      makeCell(51.559, 0.07, {
        bestStationId: "ilford",
        bestStationName: "Ilford",
        p90Mins: 30,
        medianRent1BedGbp: 1600,
      }),
      makeCell(51.491, 0.068, {
        bestStationId: "woolwich",
        bestStationName: "Woolwich",
        p90Mins: 35,
        medianRent1BedGbp: 0,
      }),
    ];

    const byRent = buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "rent",
    });

    // Cheapest rent first, breaking ties by shortest commute then station name;
    // unpriced (0) sorts after all priced stations.
    expect(byRent.map((a) => a.stationName)).toEqual([
      "Barking",
      "Ilford",
      "Walthamstow Central",
      "Finsbury Park",
      "Stratford",
      "Woolwich",
    ]);

    const byCommute = buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "commute",
    });

    // Shortest commute first, breaking ties by lowest non-zero rent then name.
    expect(byCommute.map((a) => a.stationName)).toEqual([
      "Finsbury Park",
      "Stratford",
      "Ilford",
      "Walthamstow Central",
      "Woolwich",
      "Barking",
    ]);
  });

  it("uses the active bedroom band and respects maxRentGbp budget caps", () => {
    const cells: HexCommuteCell[] = [
      makeCell(51.539, 0.081, {
        bestStationId: "barking",
        bestStationName: "Barking",
        p90Mins: 40,
        medianRentGbp: 1900,
        medianRent1BedGbp: 1450,
        medianRent2BedGbp: 2150,
        medianRent3BedGbp: 2600,
      }),
      makeCell(51.559, 0.07, {
        bestStationId: "ilford",
        bestStationName: "Ilford",
        p90Mins: 38,
        medianRentGbp: 2050,
        medianRent1BedGbp: 1550,
        medianRent2BedGbp: 1950,
        medianRent3BedGbp: 2400,
      }),
      makeCell(51.588, -0.02, {
        bestStationId: "walthamstow",
        bestStationName: "Walthamstow Central",
        p90Mins: 28,
        medianRentGbp: 2200,
        medianRent1BedGbp: 1650,
        medianRent2BedGbp: 0,
        medianRent3BedGbp: 2800,
      }),
    ];

    const twoBedCapped = buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: 2000,
      rentBedrooms: "2bed",
      sortBy: "rent",
    });

    // Only Ilford has a non-zero 2-bed rent <= 2000 (Barking is 2150, Walthamstow is missing 0).
    expect(twoBedCapped.map((a) => [a.stationName, a.rentGbp])).toEqual([
      ["Ilford", 1950],
    ]);

    const allSizes = buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "all",
      sortBy: "rent",
    });
    expect(allSizes.map((a) => [a.stationName, a.rentGbp])).toEqual([
      ["Barking", 1900],
      ["Ilford", 2050],
      ["Walthamstow Central", 2200],
    ]);
  });

  it("filters out unreachable cells, missing station metadata, and enforces limit", () => {
    const cells: HexCommuteCell[] = [
      makeCell(51.501, -0.1, {
        bestStationId: "too_slow",
        bestStationName: "Too Slow",
        p90Mins: 65,
        medianRent1BedGbp: 1200,
      }),
      makeCell(51.505, -0.1, {
        bestStationId: "null_time",
        bestStationName: "Unreachable",
        p90Mins: null,
        medianRent1BedGbp: 1100,
      }),
      makeCell(51.509, -0.1, {
        bestStationId: "",
        bestStationName: "Missing Id",
        p90Mins: 20,
        medianRent1BedGbp: 1000,
      }),
      makeCell(51.513, -0.1, {
        bestStationId: "missing_name",
        bestStationName: "   ",
        p90Mins: 20,
        medianRent1BedGbp: 1000,
      }),
    ];

    // Add 10 valid reachable stations.
    for (let i = 0; i < 10; i += 1) {
      cells.push(
        makeCell(51.45 + i * 0.015, -0.05 + i * 0.01, {
          bestStationId: `st_${i}`,
          bestStationName: `Station ${i}`,
          p90Mins: 25 + i,
          medianRent1BedGbp: 1300 + i * 50,
        }),
      );
    }

    const defaultLimit = buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
    });

    expect(defaultLimit).toHaveLength(8);
    expect(defaultLimit[0]!.stationName).toBe("Station 0");
    expect(defaultLimit[7]!.stationName).toBe("Station 7");

    expect(
      buildTopAreasShortlist(cells, {
        mode: "p90",
        maxCutoffMins: 60,
        maxRentGbp: null,
        limit: 0,
      }),
    ).toEqual([]);
  });

  it("returns an empty array when no cells match", () => {
    expect(
      buildTopAreasShortlist([], {
        mode: "p90",
        maxCutoffMins: 45,
        maxRentGbp: 1800,
      }),
    ).toEqual([]);
  });

  it("preserves null walkMins when missing while keeping explicit zero walkMins", () => {
    const missingWalk = makeCell(51.539, 0.081, {
      bestStationId: "barking",
      bestStationName: "Barking",
      p90Mins: 40,
      medianRent1BedGbp: 1400,
      walkMins: undefined,
    });
    const zeroWalk = makeCell(51.559, 0.07, {
      bestStationId: "ilford",
      bestStationName: "Ilford",
      p90Mins: 36,
      medianRent1BedGbp: 1500,
      walkMins: 0,
    });

    const result = buildTopAreasShortlist([missingWalk, zeroWalk], {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
    });

    expect(result).toHaveLength(2);
    expect(result[0]!.stationName).toBe("Barking");
    expect(result[0]!.walkMins).toBeNull();
    expect(result[1]!.stationName).toBe("Ilford");
    expect(result[1]!.walkMins).toBe(0);
  });

  it("falls back to nearestStation as approximate with null walkMins and omits walkMins exceeding activeMins", () => {
    const wasmNearestOnly = makeCell(51.539, 0.081, {
      bestStationId: undefined,
      bestStationName: undefined,
      nearestStationId: "0",
      nearestStationName: "Slow Local",
      walkMins: undefined,
      p90Mins: 30,
      medianRent1BedGbp: 1400,
    });
    const directWalkCapped = makeCell(51.53, -0.123, {
      bestStationId: "kings_cross",
      bestStationName: "King's Cross",
      walkMins: 10,
      p90Mins: 2,
      medianRent1BedGbp: 1500,
    });

    const result = buildTopAreasShortlist([wasmNearestOnly, directWalkCapped], {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
    });

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      stationId: "0",
      stationName: "Slow Local",
      isApproximateStation: true,
      activeMins: 30,
      walkMins: null,
    });
    expect(result[1]).toMatchObject({
      stationId: "kings_cross",
      stationName: "King's Cross",
      isApproximateStation: false,
      activeMins: 2,
      walkMins: null,
    });
  });

  it("includes direct-walk workplace areas from real LondonDemoEngine output", () => {
    const engine = new LondonDemoEngine();

    // King's Cross under Fastest ("commute") should place King's Cross at the top
    // rather than skipping direct-walk cells near the workplace.
    const kingsCrossResp = engine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: hubToPinInput(getOfficeHub("kings_cross")),
      pinB: null,
      maxCutoffMins: 60,
    });
    const fastestKingsCross = buildTopAreasShortlist(kingsCrossResp.cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "commute",
    });
    expect(fastestKingsCross.length).toBeGreaterThan(0);
    expect(fastestKingsCross[0]).toMatchObject({
      stationId: "kings_cross",
      stationName: "King's Cross St Pancras",
      isApproximateStation: true,
      walkMins: null,
    });
    expect(fastestKingsCross[0]!.activeMins).toBeLessThanOrEqual(5);

    // Bank at a tight 15-minute cutoff should return non-empty areas (direct-walk
    // cells around Bank / central London) under both Cheapest and Fastest.
    const bankResp = engine.computeIsochrone({
      requestId: 2,
      mode: "p90",
      trip: "morning",
      pinA: hubToPinInput(getOfficeHub("bank_monument")),
      pinB: null,
      maxCutoffMins: 15,
    });
    for (const sortBy of ["rent", "commute"] as const) {
      const bankShortlist = buildTopAreasShortlist(bankResp.cells, {
        mode: "p90",
        maxCutoffMins: 15,
        maxRentGbp: null,
        rentBedrooms: "1bed",
        sortBy,
      });
      expect(bankShortlist.length).toBeGreaterThan(0);
      expect(bankShortlist.some((area) => area.stationId === "bank")).toBe(
        true,
      );
      expect(bankShortlist.every((area) => area.activeMins <= 15)).toBe(true);
    }

    // Liverpool Street at a 15-minute cutoff also remains populated.
    const livStResp = engine.computeIsochrone({
      requestId: 3,
      mode: "p90",
      trip: "morning",
      pinA: hubToPinInput(getOfficeHub("liverpool_street")),
      pinB: null,
      maxCutoffMins: 15,
    });
    const livStShortlist = buildTopAreasShortlist(livStResp.cells, {
      mode: "p90",
      maxCutoffMins: 15,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "commute",
    });
    expect(livStShortlist.length).toBeGreaterThan(0);
    expect(livStShortlist[0]!.stationId).toBe("liverpool_street");
  });

  it("populates nearestStationId on every reachable direct-walk cell in two-workplace LondonDemoEngine mode", () => {
    const engine = new LondonDemoEngine();
    const response = engine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: hubToPinInput(getOfficeHub("bank_monument")),
      pinB: hubToPinInput(getOfficeHub("liverpool_street")),
      maxCutoffMins: 60,
    });

    const directWalkReachable = response.cells.filter(
      (cell) => cell.p90Mins !== null && !cell.bestStationId,
    );
    expect(directWalkReachable.length).toBeGreaterThan(0);
    for (const cell of directWalkReachable) {
      expect(cell.nearestStationId).toBeTruthy();
      expect(cell.nearestStationName).toBeTruthy();
    }

    const shortlist = buildTopAreasShortlist(response.cells, {
      mode: "p90",
      maxCutoffMins: 15,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "commute",
    });
    expect(shortlist.length).toBeGreaterThan(0);
    expect(shortlist.every((area) => area.activeMins <= 15)).toBe(true);
  });

  it("ranks Best match by weighted commute, rent, and crime, and exposes crimeRatePer1k", () => {
    const cells: HexCommuteCell[] = [
      // Balanced: good commute, good rent, low crime -> should win Best match.
      makeCell(51.564, -0.106, {
        bestStationId: "balanced",
        bestStationName: "Balanced Town",
        p90Mins: 27,
        medianRent1BedGbp: 1650,
        crimeRatePer1k: 45,
      }),
      // Fastest but expensive and high crime.
      makeCell(51.515, -0.13, {
        bestStationId: "fast_expensive",
        bestStationName: "Central Soho",
        p90Mins: 15,
        medianRent1BedGbp: 2600,
        crimeRatePer1k: 145,
      }),
      // Cheapest but slow and high crime.
      makeCell(51.539, 0.081, {
        bestStationId: "cheap_slow",
        bestStationName: "Far East",
        p90Mins: 57,
        medianRent1BedGbp: 1400,
        crimeRatePer1k: 125,
      }),
    ];

    const result = buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "best",
    });

    // Scores (maxCutoff=60, rent [1400..2600], crime [45..145]):
    // Balanced: 0.45*(27/60) + 0.35*(250/1200) + 0.20*0 = 0.2025 + 0.0729 + 0 = 0.2754
    // Central:  0.45*(15/60) + 0.35*1 + 0.20*1 = 0.1125 + 0.35 + 0.20 = 0.6625
    // Far East: 0.45*(57/60) + 0.35*0 + 0.20*(80/100) = 0.4275 + 0 + 0.16 = 0.5875
    expect(result.map((a) => a.stationName)).toEqual([
      "Balanced Town",
      "Far East",
      "Central Soho",
    ]);
    expect(result.map((a) => a.crimeRatePer1k)).toEqual([45, 125, 145]);
  });

  it("re-weights Best match cleanly when crime is absent, penalizes missing rent, and handles missing crime neutrally", () => {
    // 1. No crime data on any cell -> 0.55 commute + 0.45 rent; missing rent gets 0.75 penalty.
    const noCrimeCells: HexCommuteCell[] = [
      makeCell(51.54, 0.01, {
        bestStationId: "missing_rent",
        bestStationName: "Unpriced Fast",
        p90Mins: 24,
        medianRent1BedGbp: 0,
      }),
      makeCell(51.55, 0.02, {
        bestStationId: "affordable",
        bestStationName: "Affordable Mid",
        p90Mins: 30,
        medianRent1BedGbp: 1500,
      }),
      makeCell(51.56, 0.03, {
        bestStationId: "pricy",
        bestStationName: "Pricy Mid",
        p90Mins: 30,
        medianRent1BedGbp: 2500,
      }),
    ];

    const noCrimeRanked = buildTopAreasShortlist(noCrimeCells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "best",
    });

    // Affordable: 0.55*(30/60) + 0.45*0 = 0.275
    // Unpriced:   0.55*(24/60) + 0.45*0.75 = 0.22 + 0.3375 = 0.5575
    // Pricy:      0.55*(30/60) + 0.45*1 = 0.275 + 0.45 = 0.725
    expect(noCrimeRanked.map((a) => a.stationName)).toEqual([
      "Affordable Mid",
      "Unpriced Fast",
      "Pricy Mid",
    ]);
    expect(noCrimeRanked.every((a) => a.crimeRatePer1k === 0)).toBe(true);

    // 2. Partial crime data: missing crime gets neutral 0.5 (beats high crime, trails low crime).
    const partialCrimeCells: HexCommuteCell[] = [
      makeCell(51.54, 0.01, {
        bestStationId: "low_crime",
        bestStationName: "Low Crime",
        p90Mins: 30,
        medianRent1BedGbp: 1800,
        crimeRatePer1k: 40,
      }),
      makeCell(51.55, 0.02, {
        bestStationId: "no_crime",
        bestStationName: "Missing Crime",
        p90Mins: 30,
        medianRent1BedGbp: 1800,
        crimeRatePer1k: 0,
      }),
      makeCell(51.56, 0.03, {
        bestStationId: "high_crime",
        bestStationName: "High Crime",
        p90Mins: 30,
        medianRent1BedGbp: 1800,
        crimeRatePer1k: 140,
      }),
    ];

    const partialRanked = buildTopAreasShortlist(partialCrimeCells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "best",
    });
    expect(partialRanked.map((a) => a.stationName)).toEqual([
      "Low Crime",
      "Missing Crime",
      "High Crime",
    ]);
  });

  it("tie-breaks Best match deterministically by activeMins, effectiveRent, crimeRatePer1k (missing last), stationName, walkSort, hexId", () => {
    // Equal rents and equal crime rates (or single value -> normalized 0) force tie-breakers.
    const sameStatsA = makeCell(51.54, 0.01, {
      bestStationId: "st_b",
      bestStationName: "Beta Station",
      p90Mins: 30,
      walkMins: 4,
      medianRent1BedGbp: 1600,
      crimeRatePer1k: 60,
    });
    const sameStatsB = makeCell(51.55, 0.02, {
      bestStationId: "st_a",
      bestStationName: "Alpha Station",
      p90Mins: 30,
      walkMins: 8,
      medianRent1BedGbp: 1600,
      crimeRatePer1k: 60,
    });
    // Within Alpha Station, shorter walk wins tie-break when commute, rent, crime match.
    const sameStatsAShortWalk = makeCell(51.551, 0.021, {
      bestStationId: "st_a",
      bestStationName: "Alpha Station",
      p90Mins: 30,
      walkMins: 3,
      medianRent1BedGbp: 1600,
      crimeRatePer1k: 60,
    });

    const tied = buildTopAreasShortlist(
      [sameStatsA, sameStatsB, sameStatsAShortWalk],
      {
        mode: "p90",
        maxCutoffMins: 60,
        maxRentGbp: null,
        rentBedrooms: "1bed",
        sortBy: "best",
      },
    );
    expect(tied.map((a) => a.stationName)).toEqual([
      "Alpha Station",
      "Beta Station",
    ]);
    expect(tied[0]!.hexId).toBe(sameStatsAShortWalk.h3Index);

    // Same score via identical stats except missing crime sorts after known crime when single crime value exists:
    // Verify missing crime (0) sorts after known crime on exact score ties when hasCrime=false.
    const missingCrime = makeCell(51.56, 0.03, {
      bestStationId: "st_missing",
      bestStationName: "Missing Crime",
      p90Mins: 30,
      medianRent1BedGbp: 1600,
      crimeRatePer1k: 0,
    });
    const knownCrime = makeCell(51.57, 0.04, {
      bestStationId: "st_known",
      bestStationName: "Known Crime",
      p90Mins: 30,
      medianRent1BedGbp: 1600,
      crimeRatePer1k: 60,
    });
    // With only one positive crime value, crimeNorm is 0 for knownCrime vs 0.5 for missingCrime -> known wins by score too.
    const crimeTie = buildTopAreasShortlist([missingCrime, knownCrime], {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "best",
    });
    expect(crimeTie.map((a) => a.stationName)).toEqual([
      "Known Crime",
      "Missing Crime",
    ]);
  });

  it("filters by maxCrimePer1k and ignores maxCrimePer1k cleanly when hasCrime is false", () => {
    const cells: HexCommuteCell[] = [
      makeCell(51.539, 0.081, {
        bestStationId: "low",
        bestStationName: "Safe Suburb",
        p90Mins: 32,
        medianRent1BedGbp: 1500,
        crimeRatePer1k: 45,
      }),
      makeCell(51.559, 0.07, {
        bestStationId: "mid",
        bestStationName: "Mid Town",
        p90Mins: 28,
        medianRent1BedGbp: 1600,
        crimeRatePer1k: 80,
      }),
      makeCell(51.564, -0.106, {
        bestStationId: "high",
        bestStationName: "Busy Hub",
        p90Mins: 20,
        medianRent1BedGbp: 1700,
        crimeRatePer1k: 115,
      }),
      makeCell(51.588, -0.02, {
        bestStationId: "missing",
        bestStationName: "Unknown Crime",
        p90Mins: 25,
        medianRent1BedGbp: 1400,
        crimeRatePer1k: 0,
      }),
    ];

    const capped80 = buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      maxCrimePer1k: 80,
      hasCrime: true,
      sortBy: "rent",
    });
    expect(capped80.map((a) => a.stationName)).toEqual([
      "Safe Suburb",
      "Mid Town",
    ]);

    const capped50 = buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      maxCrimePer1k: 50,
      hasCrime: true,
      sortBy: "rent",
    });
    expect(capped50.map((a) => a.stationName)).toEqual(["Safe Suburb"]);

    // When hasCrime is false, maxCrimePer1k is ignored so hexes are not wiped out.
    const noCrimeSnapshot = buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      maxCrimePer1k: 50,
      hasCrime: false,
      sortBy: "rent",
    });
    expect(noCrimeSnapshot.map((a) => a.stationName)).toEqual([
      "Unknown Crime",
      "Safe Suburb",
      "Mid Town",
      "Busy Hub",
    ]);
    expect(noCrimeSnapshot.every((a) => a.crimeRatePer1k === 0)).toBe(true);
  });
});

describe("ShortlistPanel", () => {
  let host: HTMLElement;

  beforeEach(() => {
    host = document.createElement("aside");
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
  });

  function sampleCells(): HexCommuteCell[] {
    return [
      makeCell(51.539, 0.081, {
        bestStationId: "barking",
        bestStationName: "Barking",
        p90Mins: 44,
        walkMins: 6,
        medianRent1BedGbp: 1400,
        medianRent2BedGbp: 1850,
      }),
      makeCell(51.564, -0.106, {
        bestStationId: "finsbury_park",
        bestStationName: "Finsbury Park",
        p90Mins: 22,
        walkMins: 4,
        medianRent1BedGbp: 1950,
        medianRent2BedGbp: 2550,
      }),
      makeCell(51.559, 0.07, {
        bestStationId: "ilford",
        bestStationName: "Ilford",
        p90Mins: 35,
        walkMins: 5,
        medianRent1BedGbp: 0,
        medianRent2BedGbp: 1700,
      }),
    ];
  }

  it("starts collapsed by default and toggles expand/collapse with accessible attributes", () => {
    const onExpandChange = vi.fn();
    const panel = new ShortlistPanel(host, {
      onSelectArea: vi.fn(),
      onExpandChange,
    });
    panel.update(makeViewState({ cells: sampleCells() }));

    const toggle = host.querySelector<HTMLButtonElement>(".shortlist-toggle")!;
    const drawer = host.querySelector<HTMLElement>(".shortlist-drawer")!;
    const title = host.querySelector<HTMLElement>(".shortlist-drawer__title")!;
    const closeBtn = host.querySelector<HTMLButtonElement>(
      ".shortlist-drawer__close",
    )!;

    expect(title.textContent).toBe("Top areas");
    expect(drawer.getAttribute("aria-label")).toBe("Top areas");
    expect(closeBtn.getAttribute("aria-label")).toBe("Close top areas");

    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("Top areas (3)");
    expect(drawer.hidden).toBe(true);

    toggle.click();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(drawer.hidden).toBe(false);
    expect(onExpandChange).toHaveBeenLastCalledWith(true);

    closeBtn.click();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(drawer.hidden).toBe(true);
    expect(document.activeElement).toBe(toggle);
    expect(onExpandChange).toHaveBeenLastCalledWith(false);

    panel.dispose();
  });

  it("toggles between Cheapest and Fastest sorting and formats active bedroom rent", () => {
    const panel = new ShortlistPanel(host, {
      onSelectArea: vi.fn(),
    });
    panel.update(makeViewState({ cells: sampleCells(), rentBedrooms: "1bed" }));
    panel.expand();

    const readRows = () =>
      [...host.querySelectorAll<HTMLButtonElement>(".shortlist-row")].map(
        (row) => ({
          station: row.querySelector(".shortlist-row__station")!.textContent,
          commute: row.querySelector(".shortlist-row__commute")!.textContent,
          walk: row.querySelector(".shortlist-row__walk")!.textContent,
          rent: row.querySelector(".shortlist-row__rent")!.textContent,
        }),
      );

    expect(readRows()).toEqual([
      {
        station: "Barking",
        commute: "44m",
        walk: "6m walk",
        rent: "\u00a31,400/mo",
      },
      {
        station: "Finsbury Park",
        commute: "22m",
        walk: "4m walk",
        rent: "\u00a31,950/mo",
      },
      {
        station: "Ilford",
        commute: "35m",
        walk: "5m walk",
        rent: "No data",
      },
    ]);

    const sortButtons = [
      ...host.querySelectorAll<HTMLButtonElement>(".shortlist-sort__btn"),
    ];
    expect(sortButtons.map((b) => b.textContent)).toEqual([
      "Best match",
      "Cheapest",
      "Fastest",
    ]);
    const [bestBtn, cheapestBtn, fastestBtn] = sortButtons;
    expect(bestBtn!.getAttribute("aria-pressed")).toBe("false");
    expect(cheapestBtn!.getAttribute("aria-pressed")).toBe("true");
    expect(fastestBtn!.getAttribute("aria-pressed")).toBe("false");

    fastestBtn!.click();
    expect(bestBtn!.getAttribute("aria-pressed")).toBe("false");
    expect(cheapestBtn!.getAttribute("aria-pressed")).toBe("false");
    expect(fastestBtn!.getAttribute("aria-pressed")).toBe("true");
    expect(readRows().map((r) => r.station)).toEqual([
      "Finsbury Park",
      "Ilford",
      "Barking",
    ]);

    bestBtn!.click();
    expect(bestBtn!.getAttribute("aria-pressed")).toBe("true");
    expect(cheapestBtn!.getAttribute("aria-pressed")).toBe("false");
    expect(fastestBtn!.getAttribute("aria-pressed")).toBe("false");

    // Switching to 2-bed updates displayed rent and re-ranks under Cheapest.
    cheapestBtn!.click();
    panel.update(makeViewState({ cells: sampleCells(), rentBedrooms: "2bed" }));
    expect(readRows().map((r) => [r.station, r.rent])).toEqual([
      ["Ilford", "\u00a31,700/mo"],
      ["Barking", "\u00a31,850/mo"],
      ["Finsbury Park", "\u00a32,550/mo"],
    ]);

    panel.dispose();
  });

  it("collapses, restores focus to toggle, and invokes onSelectArea with coordinates when a station row is clicked", () => {
    const selected: ShortlistArea[] = [];
    const panel = new ShortlistPanel(host, {
      onSelectArea: (area) => selected.push(area),
    });
    const cells = sampleCells();
    panel.update(makeViewState({ cells, rentBedrooms: "1bed" }));
    panel.expand();

    const toggle = host.querySelector<HTMLButtonElement>(".shortlist-toggle")!;
    const firstRow = host.querySelector<HTMLButtonElement>(".shortlist-row")!;
    firstRow.focus();
    expect(document.activeElement).toBe(firstRow);
    firstRow.click();

    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
    expect(selected).toHaveLength(1);
    expect(selected[0]!.stationId).toBe("barking");
    expect(selected[0]!.hexId).toBe(cells[0]!.h3Index);
    expect(selected[0]!.rentGbp).toBe(1400);
    expect(selected[0]!.activeMins).toBe(44);
    expect(Number.isFinite(selected[0]!.lat)).toBe(true);
    expect(Number.isFinite(selected[0]!.lon)).toBe(true);

    panel.dispose();
  });

  it("highlights the row matching selectedHexId with .is-selected and clears it when selection changes", () => {
    const panel = new ShortlistPanel(host, {
      onSelectArea: vi.fn(),
    });
    const cells = sampleCells();
    const barkingHex = cells[0]!.h3Index;
    const finsburyHex = cells[1]!.h3Index;

    const selectedStations = () =>
      [...host.querySelectorAll<HTMLButtonElement>(".shortlist-row")]
        .filter((row) => row.classList.contains("is-selected"))
        .map((row) => row.querySelector(".shortlist-row__station")!.textContent);

    panel.update(makeViewState({ cells, selectedHexId: null }));
    panel.expand();
    expect(selectedStations()).toEqual([]);

    panel.update(makeViewState({ cells, selectedHexId: barkingHex }));
    expect(selectedStations()).toEqual(["Barking"]);

    panel.update(makeViewState({ cells, selectedHexId: finsburyHex }));
    expect(selectedStations()).toEqual(["Finsbury Park"]);

    panel.update(makeViewState({ cells, selectedHexId: null }));
    expect(selectedStations()).toEqual([]);

    panel.dispose();
  });

  it("omits the walk subtitle fragment when walkMins is missing and renders 0m walk when zero", () => {
    const panel = new ShortlistPanel(host, {
      onSelectArea: vi.fn(),
    });
    panel.update(
      makeViewState({
        cells: [
          makeCell(51.539, 0.081, {
            bestStationId: "barking",
            bestStationName: "Barking",
            p90Mins: 41,
            walkMins: undefined,
            medianRent1BedGbp: 1400,
          }),
          makeCell(51.559, 0.07, {
            bestStationId: "ilford",
            bestStationName: "Ilford",
            p90Mins: 35,
            walkMins: 0,
            medianRent1BedGbp: 1550,
          }),
        ],
      }),
    );
    panel.expand();

    const rows = [...host.querySelectorAll<HTMLButtonElement>(".shortlist-row")];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector(".shortlist-row__meta")!.textContent).toBe(
      "41m",
    );
    expect(rows[0]!.querySelector(".shortlist-row__walk")).toBeNull();

    expect(rows[1]!.querySelector(".shortlist-row__meta")!.textContent).toBe(
      "35m \u00b7 0m walk",
    );
    expect(rows[1]!.querySelector(".shortlist-row__walk")!.textContent).toBe(
      "0m walk",
    );

    panel.dispose();
  });

  it("renders Near <station> without walk suffix for approximate cells and omits walk suffix when walkMins > activeMins", () => {
    const panel = new ShortlistPanel(host, {
      onSelectArea: vi.fn(),
    });
    panel.update(
      makeViewState({
        cells: [
          makeCell(51.539, 0.081, {
            bestStationId: undefined,
            bestStationName: undefined,
            nearestStationId: "0",
            nearestStationName: "Slow Local",
            walkMins: undefined,
            p90Mins: 30,
            medianRent1BedGbp: 1400,
          }),
          makeCell(51.53, -0.123, {
            bestStationId: "kings_cross",
            bestStationName: "King's Cross",
            p90Mins: 2,
            walkMins: 10,
            medianRent1BedGbp: 1500,
          }),
        ],
      }),
    );
    panel.expand();

    const rows = [...host.querySelectorAll<HTMLButtonElement>(".shortlist-row")];
    expect(rows).toHaveLength(2);

    expect(rows[0]!.querySelector(".shortlist-row__station")!.textContent).toBe(
      "Near Slow Local",
    );
    expect(rows[0]!.querySelector(".shortlist-row__meta")!.textContent).toBe(
      "30m",
    );
    expect(rows[0]!.querySelector(".shortlist-row__walk")).toBeNull();

    expect(rows[1]!.querySelector(".shortlist-row__station")!.textContent).toBe(
      "King's Cross",
    );
    expect(rows[1]!.querySelector(".shortlist-row__meta")!.textContent).toBe(
      "2m",
    );
    expect(rows[1]!.querySelector(".shortlist-row__walk")).toBeNull();

    panel.dispose();
  });

  it("closes on Escape without clobbering unrelated window Escape listeners and cleans up on dispose", () => {
    const panel = new ShortlistPanel(host, {
      onSelectArea: vi.fn(),
    });
    const unrelatedEscape = vi.fn();
    window.addEventListener("keydown", unrelatedEscape);

    try {
      panel.update(makeViewState({ cells: sampleCells() }));
      panel.expand();

      const toggle =
        host.querySelector<HTMLButtonElement>(".shortlist-toggle")!;
      const firstRow = host.querySelector<HTMLButtonElement>(".shortlist-row")!;
      firstRow.focus();
      expect(document.activeElement).toBe(firstRow);

      // Escape inside drawer closes shortlist, returns focus, and stops propagation.
      firstRow.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(toggle);
      expect(unrelatedEscape).not.toHaveBeenCalled();

      // Escape on window while expanded also closes shortlist without firing later handlers.
      panel.expand();
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(unrelatedEscape).not.toHaveBeenCalled();

      // Pressing Escape while collapsed passes through to unrelated window handlers.
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
      expect(unrelatedEscape).toHaveBeenCalledTimes(1);

      // After dispose(), Escape does not close the panel or block window listeners.
      panel.expand();
      panel.dispose();
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(unrelatedEscape).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener("keydown", unrelatedEscape);
      panel.dispose();
    }
  });

  it("shows loading, empty, inspector-open, and reset states cleanly", () => {
    const panel = new ShortlistPanel(host, {
      onSelectArea: vi.fn(),
    });

    panel.update(makeViewState({ cells: [], loading: true }));
    expect(host.querySelector(".shortlist-toggle")!.textContent).toContain(
      "Top areas",
    );
    expect(host.querySelector(".shortlist-empty")!.textContent).toContain(
      "Updating reachable areas",
    );

    panel.update(
      makeViewState({ cells: [], loading: false, inspectorOpen: true }),
    );
    expect(host.classList.contains("shortlist-panel--inspector-open")).toBe(
      true,
    );
    expect(host.querySelector(".shortlist-toggle")!.textContent).toContain(
      "Top areas (0)",
    );
    expect(host.querySelector(".shortlist-empty")!.textContent).toContain(
      "No station areas match",
    );

    panel.update(makeViewState({ cells: sampleCells(), inspectorOpen: false }));
    panel.expand();
    const toggle = host.querySelector<HTMLButtonElement>(".shortlist-toggle")!;
    const [bestBtn, cheapestBtn, fastestBtn] = [
      ...host.querySelectorAll<HTMLButtonElement>(".shortlist-sort__btn"),
    ];
    fastestBtn!.click();
    expect(bestBtn!.getAttribute("aria-pressed")).toBe("false");
    expect(cheapestBtn!.getAttribute("aria-pressed")).toBe("false");
    expect(fastestBtn!.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    panel.reset();
    expect(bestBtn!.getAttribute("aria-pressed")).toBe("false");
    expect(cheapestBtn!.getAttribute("aria-pressed")).toBe("true");
    expect(fastestBtn!.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    panel.dispose();
  });

  it("includes Both pins in the drawer subtitle only when coupleMode is enabled", () => {
    const panel = new ShortlistPanel(host, {
      onSelectArea: vi.fn(),
    });
    const subtitle = host.querySelector(".shortlist-drawer__subtitle")!;

    panel.update(makeViewState({ cells: sampleCells(), coupleMode: false }));
    expect(subtitle.textContent).not.toContain("Both pins");

    panel.update(makeViewState({ cells: sampleCells(), coupleMode: true }));
    expect(subtitle.textContent).toContain("Both pins");

    panel.dispose();
  });

  it("labels cycle rows as Nm cycle and walk rows as Nm walk", () => {
    const panel = new ShortlistPanel(host, {
      onSelectArea: vi.fn(),
    });
    const cycleCell = makeCell(51.539, 0.081, {
      bestStationId: "barking",
      bestStationName: "Barking",
      p90Mins: 34,
      walkMins: 12,
      accessMode: "cycle",
      medianRent1BedGbp: 1400,
    });
    const walkCell = makeCell(51.559, 0.07, {
      bestStationId: "ilford",
      bestStationName: "Ilford",
      p90Mins: 38,
      walkMins: 7,
      accessMode: "walk",
      medianRent1BedGbp: 1550,
    });

    const shortlist = buildTopAreasShortlist([cycleCell, walkCell], {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
    });
    expect(shortlist[0]).toMatchObject({
      stationName: "Barking",
      walkMins: 12,
      accessMode: "cycle",
    });
    expect(shortlist[1]).toMatchObject({
      stationName: "Ilford",
      walkMins: 7,
      accessMode: "walk",
    });

    panel.update(makeViewState({ cells: [cycleCell, walkCell] }));
    panel.expand();

    const walkLabels = [
      ...host.querySelectorAll(".shortlist-row__walk"),
    ].map((node) => node.textContent);
    expect(walkLabels).toEqual(["12m cycle", "7m walk"]);

    panel.dispose();
  });

  it("ignores Escape when the shortlist drawer or root is hidden", () => {
    const panel = new ShortlistPanel(host, {
      onSelectArea: vi.fn(),
    });
    const unrelatedEscape = vi.fn();
    window.addEventListener("keydown", unrelatedEscape);

    try {
      panel.update(makeViewState({ cells: sampleCells() }));
      panel.expand();
      const toggle =
        host.querySelector<HTMLButtonElement>(".shortlist-toggle")!;
      const drawer = host.querySelector<HTMLElement>("#shortlist-drawer")!;

      // 1. Drawer element hidden directly -> Escape passes through without collapsing.
      drawer.hidden = true;
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(unrelatedEscape).toHaveBeenCalledTimes(1);
      drawer.hidden = false;

      // 2. Root hidden via display: none (e.g. narrow media query) -> Escape passes through.
      host.style.display = "none";
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(unrelatedEscape).toHaveBeenCalledTimes(2);
      host.style.display = "";

      // 3. Visible again -> Escape collapses and stops propagation normally.
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(unrelatedEscape).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener("keydown", unrelatedEscape);
      panel.dispose();
    }
  });

  it("renders direct-walk Bank areas at a 15-minute cutoff instead of the empty state", () => {
    const engine = new LondonDemoEngine();
    const bankResp = engine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: hubToPinInput(getOfficeHub("bank_monument")),
      pinB: null,
      maxCutoffMins: 15,
    });

    const panel = new ShortlistPanel(host, {
      onSelectArea: vi.fn(),
    });
    panel.update(
      makeViewState({
        cells: bankResp.cells,
        mode: "p90",
        maxCutoffMins: 15,
      }),
    );
    panel.expand();

    const emptyEl = host.querySelector<HTMLElement>(".shortlist-empty")!;
    const rows = [...host.querySelectorAll<HTMLButtonElement>(".shortlist-row")];
    expect(emptyEl.hidden).toBe(true);
    expect(rows.length).toBeGreaterThan(0);
    expect(
      rows.some((row) =>
        row
          .querySelector(".shortlist-row__station")!
          .textContent?.includes("Bank / Monument"),
      ),
    ).toBe(true);

    panel.dispose();
  });

  it("supports handle/header swipe-to-dismiss, snap-back, horizontal abort, button exclusion, desktop no-op, and mid-drag hide cleanup", () => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const makePointer = (
      type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
      clientY: number,
      clientX = 180,
      pointerId = 1,
    ): PointerEvent =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
        pointerId,
        pointerType: "touch",
        button: 0,
      });

    const onExpandChange = vi.fn();
    const panel = new ShortlistPanel(host, {
      onSelectArea: vi.fn(),
      onExpandChange,
    });
    panel.update(makeViewState({ cells: sampleCells() }));
    panel.expand();

    const drawer = host.querySelector<HTMLElement>("#shortlist-drawer")!;
    const handle = host.querySelector<HTMLElement>(".shortlist-drawer__handle")!;
    const header = host.querySelector<HTMLElement>(".shortlist-drawer__header")!;
    const closeBtn = host.querySelector<HTMLButtonElement>(
      ".shortlist-drawer__close",
    )!;

    // 1. Short slow drag snaps back without collapsing.
    handle.dispatchEvent(makePointer("pointerdown", 300));
    now += 300;
    window.dispatchEvent(makePointer("pointermove", 324));
    expect(drawer.classList.contains("is-dragging")).toBe(true);
    expect(drawer.style.transform).toBe("translateY(24px)");
    now += 300;
    window.dispatchEvent(makePointer("pointerup", 324));
    expect(drawer.classList.contains("is-dragging")).toBe(false);
    expect(drawer.style.transform).toBe("");
    expect(panel.isExpanded()).toBe(true);

    // 2. Horizontal drag aborts cleanly without dismissing.
    now += 100;
    handle.dispatchEvent(makePointer("pointerdown", 300, 180));
    window.dispatchEvent(makePointer("pointermove", 302, 210));
    window.dispatchEvent(makePointer("pointermove", 390, 210));
    expect(drawer.classList.contains("is-dragging")).toBe(false);
    expect(drawer.style.transform).toBe("");
    window.dispatchEvent(makePointer("pointerup", 390, 210));
    expect(panel.isExpanded()).toBe(true);

    // 3. Interactive button inside header does not initiate drag.
    closeBtn.dispatchEvent(makePointer("pointerdown", 300));
    window.dispatchEvent(makePointer("pointermove", 390));
    expect(drawer.classList.contains("is-dragging")).toBe(false);
    window.dispatchEvent(makePointer("pointerup", 390));
    expect(panel.isExpanded()).toBe(true);

    // 4. Desktop no-op when handle is hidden.
    handle.style.display = "none";
    header.dispatchEvent(makePointer("pointerdown", 300));
    window.dispatchEvent(makePointer("pointermove", 390));
    expect(drawer.classList.contains("is-dragging")).toBe(false);
    window.dispatchEvent(makePointer("pointerup", 390));
    expect(panel.isExpanded()).toBe(true);

    // 5. Header downward swipe past threshold collapses drawer.
    handle.style.display = "flex";
    now += 100;
    header.dispatchEvent(makePointer("pointerdown", 300));
    now += 50;
    window.dispatchEvent(makePointer("pointermove", 370));
    expect(drawer.classList.contains("is-dragging")).toBe(true);
    expect(drawer.style.transform).toBe("translateY(70px)");
    window.dispatchEvent(makePointer("pointerup", 370));
    expect(drawer.classList.contains("is-dragging")).toBe(false);
    expect(drawer.style.transform).toBe("");
    expect(panel.isExpanded()).toBe(false);

    // 6. Mid-drag hide (mapPickActive) cleans up drag state and window listeners.
    panel.expand();
    handle.dispatchEvent(makePointer("pointerdown", 300));
    window.dispatchEvent(makePointer("pointermove", 330));
    expect(drawer.classList.contains("is-dragging")).toBe(true);
    expect(drawer.style.transform).toBe("translateY(30px)");
    panel.update(makeViewState({ cells: sampleCells(), mapPickActive: true }));
    expect(drawer.classList.contains("is-dragging")).toBe(false);
    expect(drawer.style.transform).toBe("");
    window.dispatchEvent(makePointer("pointermove", 390));
    expect(drawer.classList.contains("is-dragging")).toBe(false);
    expect(drawer.style.transform).toBe("");

    vi.restoreAllMocks();
    panel.dispose();
  });

  it("restores focus via onRestoreFocus only when swipe-dismissing with focus inside the drawer", () => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const makePointer = (
      type: "pointerdown" | "pointermove" | "pointerup",
      clientY: number,
    ): PointerEvent =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: 180,
        clientY,
        pointerId: 1,
        pointerType: "touch",
        button: 0,
      });

    const mobileChip = document.createElement("button");
    const outsideBtn = document.createElement("button");
    document.body.append(mobileChip, outsideBtn);

    const onRestoreFocus = vi.fn(() => {
      mobileChip.focus();
      return true;
    });
    const panel = new ShortlistPanel(host, {
      onSelectArea: vi.fn(),
      onRestoreFocus,
    });
    panel.update(makeViewState({ cells: sampleCells() }));

    const handle = host.querySelector<HTMLElement>(".shortlist-drawer__handle")!;
    const header = host.querySelector<HTMLElement>(".shortlist-drawer__header")!;
    const closeBtn = host.querySelector<HTMLButtonElement>(
      ".shortlist-drawer__close",
    )!;
    handle.style.display = "flex";

    try {
      // Focus inside drawer -> swipe dismiss restores focus to visible mobile chip.
      panel.expand();
      closeBtn.focus();
      expect(document.activeElement).toBe(closeBtn);
      header.dispatchEvent(makePointer("pointerdown", 300));
      now += 40;
      window.dispatchEvent(makePointer("pointermove", 370));
      window.dispatchEvent(makePointer("pointerup", 370));
      expect(panel.isExpanded()).toBe(false);
      expect(onRestoreFocus).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(mobileChip);

      // Focus outside drawer -> swipe dismiss does not steal focus.
      onRestoreFocus.mockClear();
      panel.expand();
      outsideBtn.focus();
      now += 100;
      header.dispatchEvent(makePointer("pointerdown", 300));
      now += 40;
      window.dispatchEvent(makePointer("pointermove", 370));
      window.dispatchEvent(makePointer("pointerup", 370));
      expect(panel.isExpanded()).toBe(false);
      expect(onRestoreFocus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(outsideBtn);
    } finally {
      mobileChip.remove();
      outsideBtn.remove();
      vi.restoreAllMocks();
      panel.dispose();
    }
  });

  it("renders compact crime metric on rows, Max crime segmented filter, empty message, callbacks, and hides row when !hasCrime", () => {
    const onSortChange = vi.fn();
    const onMaxCrimeChange = vi.fn();
    const panel = new ShortlistPanel(host, {
      onSelectArea: vi.fn(),
      onSortChange,
      onMaxCrimeChange,
    });

    const cells: HexCommuteCell[] = [
      makeCell(51.539, 0.081, {
        bestStationId: "safe",
        bestStationName: "Safe Suburb",
        p90Mins: 34,
        walkMins: 5,
        medianRent1BedGbp: 1550,
        crimeRatePer1k: 47.6,
      }),
      makeCell(51.564, -0.106, {
        bestStationId: "central",
        bestStationName: "Central Hub",
        p90Mins: 22,
        walkMins: 4,
        medianRent1BedGbp: 2200,
        crimeRatePer1k: 105.2,
      }),
    ];

    panel.update(
      makeViewState({
        cells,
        hasCrime: true,
        maxCrimePer1k: null,
        sortBy: "best",
      }),
    );
    panel.expand();

    // Sort buttons reflect controlled view.sortBy="best" and rows show XX/1k crime metric.
    const bestBtn = host.querySelector<HTMLButtonElement>(
      '[data-shortlist-sort="best"]',
    )!;
    expect(bestBtn.getAttribute("aria-pressed")).toBe("true");
    const crimeMetrics = [
      ...host.querySelectorAll(".shortlist-row__crime"),
    ].map((el) => el.textContent);
    expect(crimeMetrics).toEqual(["48/1k", "105/1k"]);

    // Max crime filter row renders Any, <=50, <=80, <=110.
    const crimeRow = host.querySelector<HTMLElement>(".shortlist-crime-filter")!;
    expect(crimeRow.hidden).toBe(false);
    const crimeButtons = [
      ...host.querySelectorAll<HTMLButtonElement>(".shortlist-crime-filter__btn"),
    ];
    expect(crimeButtons.map((b) => b.textContent)).toEqual([
      "Any",
      "\u226450",
      "\u226480",
      "\u2264110",
    ]);
    expect(crimeButtons[0]!.getAttribute("aria-pressed")).toBe("true");

    // Clicking <=50 fires callback, updates subtitle, and filters out Central Hub (105/1k).
    crimeButtons[1]!.click();
    expect(onMaxCrimeChange).toHaveBeenCalledWith(50);
    expect(host.querySelector(".shortlist-drawer__subtitle")!.textContent).toContain(
      "\u226450/1k",
    );
    expect(
      [...host.querySelectorAll(".shortlist-row__station")].map(
        (el) => el.textContent,
      ),
    ).toEqual(["Safe Suburb"]);

    // Filtering out all areas with an active crime cap shows the crime-aware empty message.
    panel.update(
      makeViewState({
        cells: [cells[1]!],
        hasCrime: true,
        maxCrimePer1k: 50,
        sortBy: "best",
      }),
    );
    expect(host.querySelector<HTMLElement>(".shortlist-empty")!.hidden).toBe(
      false,
    );
    expect(host.querySelector(".shortlist-empty")!.textContent).toBe(
      "No areas match the active commute, rent, and crime filters.",
    );

    // Clicking Cheapest fires onSortChange("rent").
    host
      .querySelector<HTMLButtonElement>('[data-shortlist-sort="rent"]')!
      .click();
    expect(onSortChange).toHaveBeenCalledWith("rent");

    // When hasCrime is false, the Max crime row hides and maxCrimePer1k is ignored.
    panel.update(
      makeViewState({
        cells,
        hasCrime: false,
        maxCrimePer1k: 50,
      }),
    );
    expect(crimeRow.hidden).toBe(true);
    expect(host.querySelectorAll(".shortlist-row")).toHaveLength(2);
    expect(host.querySelectorAll(".shortlist-row__crime")).toHaveLength(0);

    panel.dispose();
  });
});
