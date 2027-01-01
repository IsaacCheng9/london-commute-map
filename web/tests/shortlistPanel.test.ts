// @vitest-environment jsdom
import { cellToLatLng, latLngToCell } from "h3-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AspectKey } from "../src/map/areaAspects";
import { rankWhatMatters } from "../src/map/whatMatters";
import { setPlaceFinder } from "../src/ui/areaName";
import { notes } from "../src/ui/figureInfo";
import type { ShortlistPanelViewState } from "../src/ui/topAreas/panel";
import {
  buildTopAreasShortlist,
  type BuildTopAreasShortlistOptions,
  type ShortlistArea,
  type ShortlistSortBy,
} from "../src/ui/topAreas/ranking";
import {
  DEFAULT_SHORTLIST_WEIGHTS,
  SHORTLIST_WEIGHT_PRESETS,
  resolveEffectiveShortlistWeights,
} from "../src/ui/topAreas/weights";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import {
  getOfficeHub,
  hubToPinInput,
  type HexCommuteCell,
} from "../src/worker/types";
import type { NearStations } from "../src/worker/nearStations";
import { moveSlider } from "./moveSlider";
import { matchWidth } from "./setup";
import { createPanel, makeViewState } from "./topAreasPanel";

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

/** Create a panel that keeps the chosen ranking and limit, as the app does. */
function createLivePanel(host: HTMLElement) {
  let view = makeViewState();
  const update = (patch: Partial<ShortlistPanelViewState>) => {
    view = { ...view, ...patch };
    panel.update(view);
  };
  const panel = createPanel(host, {
    onSortChange: (sortBy) => update({ sortBy }),
    onMaxCrimeChange: (maxCrimePer1k) => update({ maxCrimePer1k }),
  });
  return { panel, update };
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

  it("falls back to the nearest station where the map knows no route", () => {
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
      activeMins: 30,
    });
    expect(result[1]).toMatchObject({
      stationId: "kings_cross",
      stationName: "King's Cross",
      activeMins: 2,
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

    // Closely bracketed with-crime ranking at maxCutoffMins=40 (rent [1500..2500],
    // crime [40..140]):
    // - Mid Risky    (16m, 1500, 140): 0.45*0.4 + 0.35*0.0 + 0.20*1.0 = 0.380
    // - Fast Pricier (4m,  2500, 40):  0.45*0.1 + 0.35*1.0 + 0.20*0.0 = 0.395
    // - Safe Mid     (20m, 2000, 40):  0.45*0.5 + 0.35*0.5 + 0.20*0.0 = 0.400
    // - Slow Cheaper (36m, 1500, 40):  0.45*0.9 + 0.35*0.0 + 0.20*0.0 = 0.405
    // - Risky Cheap  (20m, 1500, 140): 0.45*0.5 + 0.35*0.0 + 0.20*1.0 = 0.425
    // Dropping the crime weight (0.2 -> 0.05) moves Risky Cheap (0.275) ahead of Safe Mid.
    // Dropping the commute weight (0.45 -> 0.3) or hardcoding cutoffDenom to 60
    // moves Slow Cheaper (0.270) ahead of Fast Pricier (0.380).
    const bracketedCells: HexCommuteCell[] = [
      makeCell(51.54, 0.01, {
        bestStationId: "risky_cheap",
        bestStationName: "Risky Cheap",
        p90Mins: 20,
        medianRent1BedGbp: 1500,
        crimeRatePer1k: 140,
      }),
      makeCell(51.55, 0.02, {
        bestStationId: "slow_cheaper",
        bestStationName: "Slow Cheaper",
        p90Mins: 36,
        medianRent1BedGbp: 1500,
        crimeRatePer1k: 40,
      }),
      makeCell(51.56, 0.03, {
        bestStationId: "safe_mid",
        bestStationName: "Safe Mid",
        p90Mins: 20,
        medianRent1BedGbp: 2000,
        crimeRatePer1k: 40,
      }),
      makeCell(51.57, 0.04, {
        bestStationId: "fast_pricier",
        bestStationName: "Fast Pricier",
        p90Mins: 4,
        medianRent1BedGbp: 2500,
        crimeRatePer1k: 40,
      }),
      makeCell(51.58, 0.05, {
        bestStationId: "mid_risky",
        bestStationName: "Mid Risky",
        p90Mins: 16,
        medianRent1BedGbp: 1500,
        crimeRatePer1k: 140,
      }),
    ];

    const bracketedResult = buildTopAreasShortlist(bracketedCells, {
      mode: "p90",
      maxCutoffMins: 40,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "best",
    });
    expect(bracketedResult.map((a) => a.stationName)).toEqual([
      "Mid Risky",
      "Fast Pricier",
      "Safe Mid",
      "Slow Cheaper",
      "Risky Cheap",
    ]);
  });

  it("counts what matters in Best match, both between stations and around each one", () => {
    const at = (lat: number, id: string, p90Mins: number) =>
      makeCell(lat, 0.07, {
        bestStationId: id,
        bestStationName: id,
        p90Mins,
        medianRent1BedGbp: 1500,
        crimeRatePer1k: 50,
      });
    const [near, quiet, other] = [
      at(51.5, "Loud", 20),
      at(51.52, "Loud", 24),
      at(51.54, "Middling", 22),
    ];
    const cells = [near!, quiet!, other!];
    const figures = {
      h3Indexes: cells.map((cell) => cell.h3Index),
      noiseDb: Uint8Array.of(70, 40, 55),
      schoolWalkMins: {},
    };
    const list = (sortBy: ShortlistSortBy, matters: readonly AspectKey[]) =>
      buildTopAreasShortlist(cells, {
        mode: "p90",
        maxCutoffMins: 60,
        maxRentGbp: null,
        sortBy,
        whatMatters: rankWhatMatters(figures, matters, "good_any"),
      }).map(({ hexId }) => hexId);
    expect(list("best", [])).toEqual([near!.h3Index, other!.h3Index]);
    expect(list("best", ["quiet"])).toEqual([quiet!.h3Index, other!.h3Index]);
    // Nothing else changes, and nor does Best match if the data lacks it.
    expect(list("commute", ["quiet"])).toEqual(list("commute", []));
    expect(list("best", ["gym"])).toEqual(list("best", []));
  });

  it("re-weights Best match cleanly when crime is absent, penalizes missing rent, and handles missing crime neutrally", () => {
    // 1. No crime data on any cell -> 0.55 commute + 0.45 rent; missing rent gets 0.75 penalty.
    // The three priced cells pin the exact 0.55/0.45 ratio:
    // - SlowCheap (54m, 1500):   0.55*0.9 + 0.45*0.0 = 0.495
    // - FastExpensive (6m, 2500): 0.55*0.1 + 0.45*1.0 = 0.505
    // - VerySlowCheap (60m, 1500): 0.55*1.0 + 0.45*0.0 = 0.550
    // - Unpriced (24m, 0):       0.55*0.4 + 0.45*0.75 = 0.5575
    // - PricyMid (30m, 2500):    0.55*0.5 + 0.45*1.0 = 0.725
    // Flipping if (hasCrimeValues) to if (true) uses 0.45/0.35 (+0.10), making
    // FastExpensive (0.495) beat SlowCheap (0.505). Changing WEIGHT_COMMUTE_NO_CRIME
    // from 0.55 to 0.45 makes VerySlowCheap (0.450) beat FastExpensive (0.495).
    const noCrimeCells: HexCommuteCell[] = [
      makeCell(51.54, 0.01, {
        bestStationId: "missing_rent",
        bestStationName: "Unpriced Fast",
        p90Mins: 24,
        medianRent1BedGbp: 0,
      }),
      makeCell(51.55, 0.02, {
        bestStationId: "slow_cheap",
        bestStationName: "Slow Cheap",
        p90Mins: 54,
        medianRent1BedGbp: 1500,
      }),
      makeCell(51.555, 0.025, {
        bestStationId: "fast_expensive",
        bestStationName: "Fast Expensive",
        p90Mins: 6,
        medianRent1BedGbp: 2500,
      }),
      makeCell(51.558, 0.028, {
        bestStationId: "very_slow_cheap",
        bestStationName: "Very Slow Cheap",
        p90Mins: 60,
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

    expect(noCrimeRanked.map((a) => a.stationName)).toEqual([
      "Slow Cheap",
      "Fast Expensive",
      "Very Slow Cheap",
      "Unpriced Fast",
      "Pricy Mid",
    ]);
    expect(noCrimeRanked.every((a) => a.crimeRatePer1k === 0)).toBe(true);

    // 2. Partial crime data: missing crime gets neutral 0.5, bracketed tightly
    // between crimeNorm 0.4 (80/1k) and 0.6 (100/1k) so shifting MISSING_CRIME_NEUTRAL
    // (e.g. from 0.5 to 0.9 or 0.3) flips the order.
    const partialCrimeCells: HexCommuteCell[] = [
      makeCell(51.54, 0.01, {
        bestStationId: "low_crime",
        bestStationName: "Low Crime",
        p90Mins: 30,
        medianRent1BedGbp: 1800,
        crimeRatePer1k: 40,
      }),
      makeCell(51.545, 0.015, {
        bestStationId: "below_mid_crime",
        bestStationName: "Below Mid Crime",
        p90Mins: 30,
        medianRent1BedGbp: 1800,
        crimeRatePer1k: 80,
      }),
      makeCell(51.55, 0.02, {
        bestStationId: "no_crime",
        bestStationName: "Missing Crime",
        p90Mins: 30,
        medianRent1BedGbp: 1800,
        crimeRatePer1k: 0,
      }),
      makeCell(51.555, 0.025, {
        bestStationId: "above_mid_crime",
        bestStationName: "Above Mid Crime",
        p90Mins: 30,
        medianRent1BedGbp: 1800,
        crimeRatePer1k: 100,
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
      "Below Mid Crime",
      "Missing Crime",
      "Above Mid Crime",
      "High Crime",
    ]);
  });

  it("tie-breaks Best match deterministically by activeMins, effectiveRent, crimeRatePer1k (missing last), stationName, walkSort, hexId", () => {
    // 1. activeMins tie-break on exact equal bestScore (no crime, cutoff=60, rent [1000..2000]):
    // Faster (6m, 1550) -> 0.55*(6/60) + 0.45*(550/1000) = 0.3025
    // Slower (33m, 1000) -> 0.55*(33/60) + 0.45*0 = 0.3025
    // Faster has higher rent and later stationName ("Zeta" > "Alpha"), so only activeMins breaks the tie.
    const activeMinsTie = buildTopAreasShortlist(
      [
        makeCell(51.54, 0.01, {
          bestStationId: "st_slower",
          bestStationName: "Alpha Slower",
          p90Mins: 33,
          medianRent1BedGbp: 1000,
        }),
        makeCell(51.55, 0.02, {
          bestStationId: "st_faster",
          bestStationName: "Zeta Faster",
          p90Mins: 6,
          medianRent1BedGbp: 1550,
        }),
        makeCell(51.56, 0.03, {
          bestStationId: "st_anchor",
          bestStationName: "Max Rent Anchor",
          p90Mins: 60,
          medianRent1BedGbp: 2000,
        }),
      ],
      {
        mode: "p90",
        maxCutoffMins: 60,
        maxRentGbp: null,
        rentBedrooms: "1bed",
        sortBy: "best",
      },
    );
    expect(activeMinsTie.map((a) => a.stationName)).toEqual([
      "Zeta Faster",
      "Alpha Slower",
      "Max Rent Anchor",
    ]);

    // 2a. effectiveRent tie-break (known rent vs missing rent 0) on exact equal bestScore and activeMins:
    // rent [1000..2000] -> 1750 has rentNorm = 0.75 = MISSING_RENT_PENALTY.
    // Known rent ("Zeta") beats missing rent ("Alpha") despite later stationName.
    const missingRentTie = buildTopAreasShortlist(
      [
        makeCell(51.54, 0.01, {
          bestStationId: "st_unpriced",
          bestStationName: "Alpha Unpriced",
          p90Mins: 30,
          medianRent1BedGbp: 0,
        }),
        makeCell(51.55, 0.02, {
          bestStationId: "st_priced",
          bestStationName: "Zeta Priced",
          p90Mins: 30,
          medianRent1BedGbp: 1750,
        }),
        makeCell(51.56, 0.03, {
          bestStationId: "st_min_rent",
          bestStationName: "Min Rent Anchor",
          p90Mins: 60,
          medianRent1BedGbp: 1000,
        }),
        makeCell(51.57, 0.04, {
          bestStationId: "st_max_rent",
          bestStationName: "Max Rent Anchor",
          p90Mins: 60,
          medianRent1BedGbp: 2000,
        }),
      ],
      {
        mode: "p90",
        maxCutoffMins: 60,
        maxRentGbp: null,
        rentBedrooms: "1bed",
        sortBy: "best",
      },
    );
    expect(missingRentTie.map((a) => a.stationName)).toEqual([
      "Min Rent Anchor",
      "Zeta Priced",
      "Alpha Unpriced",
      "Max Rent Anchor",
    ]);

    // 2b. effectiveRent tie-break (two positive rents) on exact equal bestScore and activeMins:
    // rent [1000..2000], crime [40..140], activeMins = 30:
    // Cheaper (1000, crime 75) -> 0.45*0.5 + 0.35*0 + 0.2*0.35 = 0.295
    // Pricier (1200, crime 40) -> 0.45*0.5 + 0.35*0.2 + 0.2*0 = 0.295
    // Cheaper has worse crime and later stationName ("Zeta" > "Alpha"), so only effectiveRent decides.
    const positiveRentTie = buildTopAreasShortlist(
      [
        makeCell(51.54, 0.01, {
          bestStationId: "st_pricier",
          bestStationName: "Alpha Pricier",
          p90Mins: 30,
          medianRent1BedGbp: 1200,
          crimeRatePer1k: 40,
        }),
        makeCell(51.55, 0.02, {
          bestStationId: "st_cheaper",
          bestStationName: "Zeta Cheaper",
          p90Mins: 30,
          medianRent1BedGbp: 1000,
          crimeRatePer1k: 75,
        }),
        makeCell(51.56, 0.03, {
          bestStationId: "st_max_anchor",
          bestStationName: "Upper Anchor",
          p90Mins: 60,
          medianRent1BedGbp: 2000,
          crimeRatePer1k: 140,
        }),
      ],
      {
        mode: "p90",
        maxCutoffMins: 60,
        maxRentGbp: null,
        rentBedrooms: "1bed",
        sortBy: "best",
      },
    );
    expect(positiveRentTie.slice(0, 2).map((a) => a.stationName)).toEqual([
      "Zeta Cheaper",
      "Alpha Pricier",
    ]);

    // 3. crimeRatePer1k tie-break on exact equal bestScore, activeMins, and rentGbp:
    // minCrime = 40, maxCrime = 120 -> known midpoint 80 has crimeNorm = 0.5,
    // matching MISSING_CRIME_NEUTRAL = 0.5 for missing crime (0).
    // Known 80 ("Zeta") beats missing 0 ("Alpha") despite later stationName.
    const crimeTie = buildTopAreasShortlist(
      [
        makeCell(51.54, 0.01, {
          bestStationId: "st_missing",
          bestStationName: "Alpha Missing Crime",
          p90Mins: 30,
          medianRent1BedGbp: 1600,
          crimeRatePer1k: 0,
        }),
        makeCell(51.55, 0.02, {
          bestStationId: "st_known_mid",
          bestStationName: "Zeta Known Mid",
          p90Mins: 30,
          medianRent1BedGbp: 1600,
          crimeRatePer1k: 80,
        }),
        makeCell(51.56, 0.03, {
          bestStationId: "st_min_crime",
          bestStationName: "Min Crime Anchor",
          p90Mins: 60,
          medianRent1BedGbp: 1600,
          crimeRatePer1k: 40,
        }),
        makeCell(51.57, 0.04, {
          bestStationId: "st_max_crime",
          bestStationName: "Max Crime Anchor",
          p90Mins: 60,
          medianRent1BedGbp: 1600,
          crimeRatePer1k: 120,
        }),
      ],
      {
        mode: "p90",
        maxCutoffMins: 60,
        maxRentGbp: null,
        rentBedrooms: "1bed",
        sortBy: "best",
      },
    );
    expect(crimeTie.slice(0, 2).map((a) => a.stationName)).toEqual([
      "Zeta Known Mid",
      "Alpha Missing Crime",
    ]);

    // 4 & 5. stationName and walkSort tie-breaks when bestScore, activeMins, rent, and crime match:
    // Assign the shorter walk to the lexicographically larger h3Index so hexId cannot mask walkSort.
    const walkHexA = latLngToCell(51.55, 0.02, 9);
    const walkHexB = latLngToCell(51.551, 0.021, 9);
    const [smallerWalkHex, largerWalkHex] = [walkHexA, walkHexB].sort((a, b) =>
      a.localeCompare(b),
    ) as [string, string];

    const stationAndWalkTie = buildTopAreasShortlist(
      [
        makeCell(51.54, 0.01, {
          bestStationId: "st_b",
          bestStationName: "Beta Station",
          p90Mins: 30,
          walkMins: 2,
          medianRent1BedGbp: 1600,
          crimeRatePer1k: 60,
        }),
        makeCell(51.55, 0.02, {
          h3Index: smallerWalkHex,
          bestStationId: "st_a",
          bestStationName: "Alpha Station",
          p90Mins: 30,
          walkMins: 8,
          medianRent1BedGbp: 1600,
          crimeRatePer1k: 60,
        }),
        makeCell(51.551, 0.021, {
          h3Index: largerWalkHex,
          bestStationId: "st_a",
          bestStationName: "Alpha Station",
          p90Mins: 30,
          walkMins: 3,
          medianRent1BedGbp: 1600,
          crimeRatePer1k: 60,
        }),
      ],
      {
        mode: "p90",
        maxCutoffMins: 60,
        maxRentGbp: null,
        rentBedrooms: "1bed",
        sortBy: "best",
      },
    );
    expect(stationAndWalkTie.map((a) => a.stationName)).toEqual([
      "Alpha Station",
      "Beta Station",
    ]);
    expect(stationAndWalkTie[0]!.hexId).toBe(largerWalkHex);

    // 6. hexId tie-break when bestScore, activeMins, rent, crime, stationName, and walkSort all match:
    const hexTieA = latLngToCell(51.58, -0.04, 9);
    const hexTieB = latLngToCell(51.585, -0.045, 9);
    const [smallerHexId, largerHexId] = [hexTieA, hexTieB].sort((a, b) =>
      a.localeCompare(b),
    ) as [string, string];
    expect(smallerHexId).not.toBe(largerHexId);

    const hexIdTie = buildTopAreasShortlist(
      [
        makeCell(51.58, -0.04, {
          h3Index: largerHexId,
          bestStationId: "st_gamma",
          bestStationName: "Gamma Station",
          p90Mins: 30,
          walkMins: 5,
          medianRent1BedGbp: 1600,
          crimeRatePer1k: 60,
        }),
        makeCell(51.585, -0.045, {
          h3Index: smallerHexId,
          bestStationId: "st_gamma",
          bestStationName: "Gamma Station",
          p90Mins: 30,
          walkMins: 5,
          medianRent1BedGbp: 1600,
          crimeRatePer1k: 60,
        }),
      ],
      {
        mode: "p90",
        maxCutoffMins: 60,
        maxRentGbp: null,
        rentBedrooms: "1bed",
        sortBy: "best",
      },
    );
    expect(hexIdTie).toHaveLength(1);
    expect(hexIdTie[0]!.hexId).toBe(smallerHexId);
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

describe("grouping stations into places", () => {
  /** List a station for each of these, quickest first. */
  const list = (
    names: readonly string[],
    near: readonly (readonly [string, string])[],
    limit?: number,
  ) => {
    const nearStations = new Map(names.map((name) => [name, new Set<string>()]));
    for (const [a, b] of near) {
      nearStations.get(a)!.add(b);
      nearStations.get(b)!.add(a);
    }
    const cells = names.map((name, i) =>
      makeCell(51.4 + i / 50, 0, {
        bestStationId: name,
        bestStationName: name,
        p90Mins: 10 + i,
      }),
    );
    return buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      sortBy: "commute",
      nearStations: { byStation: nearStations, southBank: new Set() },
      limit,
    }).map(({ stationName, activeMins, nearby }) => [
      stationName,
      activeMins,
      nearby.join(),
    ]);
  };

  it("keeps the best station of each place, so its figures fit the order", () => {
    expect(
      list(
        ["Greenwich", "Bow", "Maze Hill", "Deptford"],
        [
          ["Greenwich", "Maze Hill"],
          // Near a station in the place, but not near its first.
          ["Maze Hill", "Deptford"],
        ],
      ),
    ).toEqual([
      ["Greenwich", 10, "Maze Hill"],
      ["Bow", 11, ""],
      ["Deptford", 13, ""],
    ]);
  });

  it("names nobody's place after a pier, unless no station is listed near it", () => {
    const names = ["Canary Wharf Pier", "Canary Wharf", "Rotherhithe Pier"];
    expect(list(names, [["Canary Wharf Pier", "Canary Wharf"]])).toEqual([
      ["Canary Wharf", 11, ""],
      ["Rotherhithe Pier", 12, ""],
    ]);
  });

  it("names stations with one name once, and fills the list after grouping", () => {
    const names = ["Stratford", "Stratford DLR", "Maryland", "Bow", "Leyton"];
    const near = [
      ["Stratford", "Stratford DLR"],
      ["Stratford", "Maryland"],
    ] as const;
    expect(list(names, near, 2)).toEqual([
      ["Stratford", 10, "Maryland"],
      ["Bow", 13, ""],
    ]);
  });

  it("groups bus stops by distance, as nothing gives the walk between them", () => {
    const stop = (name: string, lat: number, p90Mins: number) =>
      makeCell(lat, 0.3, {
        bestStationId: name,
        bestStationName: `${name} (Bus)`,
        p90Mins,
      });
    const options = {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      sortBy: "commute",
    } as const;
    const cells = [stop("A", 51.5, 20), stop("B", 51.505, 21), stop("C", 51.52, 22)];
    const names = (nearStations?: NearStations) =>
      buildTopAreasShortlist(cells, { ...options, nearStations }).map(
        ({ stationId, nearby }) => [stationId, ...nearby],
      );
    const byStation = new Map<string, Set<string>>();
    expect(names({ byStation, southBank: new Set() })).toEqual([
      ["A", "B"],
      ["C"],
    ]);
    // The Thames can be between two that are close.
    const southBank = new Set([cells[1]!.h3Index]);
    expect(names({ byStation, southBank })).toEqual([["A"], ["B"], ["C"]]);
    // Older data can't say which stations are near each other.
    expect(names()).toEqual([["A"], ["B"], ["C"]]);
  });

  it("adds a tied bus stop to the first place within 1 km even when full", () => {
    const stop = (name: string, lat: number, lon: number) =>
      makeCell(lat, lon, {
        bestStationId: name,
        bestStationName: `${name} (Bus)`,
      });
    const cells = [
      stop("A", 51.5, 0),
      stop("B", 51.514, 0),
      // Put the centre of C 972 m from A and 693 m from B.
      stop("C", 51.508, 0.004),
      // Keep D almost level with A, but 1,181 m away to the east.
      stop("D", 51.5, 0.016),
    ];
    const areas = buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      sortBy: "commute",
      nearStations: { byStation: new Map(), southBank: new Set() },
      limit: 2,
    });
    expect(areas.map(({ stationId, nearby }) => [stationId, ...nearby])).toEqual([
      ["A", "C"],
      ["B"],
    ]);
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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
    const panel = createPanel(host, {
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

  it("starts with Best match, toggles between Cheapest and Fastest sorting, and formats active bedroom rent", () => {
    const { panel, update } = createLivePanel(host);
    update({ cells: sampleCells() });
    panel.expand();

    const readRows = () =>
      [...host.querySelectorAll<HTMLButtonElement>(".shortlist-row")].map(
        (row) => ({
          station: row.querySelector(".shortlist-row__station")!.textContent,
          commute: row.querySelector(".shortlist-row__commute")!.textContent,
          rent: row.querySelector(".shortlist-row__rent")!.textContent,
        }),
      );

    const sortButtons = [
      ...host.querySelectorAll<HTMLButtonElement>(".shortlist-sort__btn"),
    ];
    expect(sortButtons.map((b) => b.textContent)).toEqual([
      "Best match",
      "Cheapest",
      "Fastest",
      "Total cost",
    ]);
    const [bestBtn, cheapestBtn, fastestBtn] = sortButtons;
    expect(bestBtn!.getAttribute("aria-pressed")).toBe("true");
    cheapestBtn!.click();
    expect(readRows()).toEqual([
      {
        station: "Barking",
        commute: "44 min",
        rent: "rent \u00a31,400",
      },
      {
        station: "Finsbury Park",
        commute: "22 min",
        rent: "rent \u00a31,950",
      },
      {
        station: "Ilford",
        commute: "35 min",
        rent: "Not known",
      },
    ]);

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
    update({ rentBedrooms: "2bed" });
    expect(readRows().map((r) => [r.station, r.rent])).toEqual([
      ["Ilford", "rent \u00a31,700"],
      ["Barking", "rent \u00a31,850"],
      ["Finsbury Park", "rent \u00a32,550"],
    ]);

    panel.dispose();
  });

  it("collapses, restores focus to toggle, and invokes onSelectArea with coordinates when a station row is clicked in a narrow window", () => {
    window.matchMedia = (query) => matchWidth(query, 1100);
    const selected: ShortlistArea[] = [];
    const panel = createPanel(host, {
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
    const panel = createPanel(host);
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

  it("says how each area does on what matters, on a line of its own", () => {
    const cells = sampleCells();
    const h3Indexes = cells.map((cell) => cell.h3Index);
    const areaFigures = {
      h3Indexes,
      gymWalkMins: Uint8Array.of(9, 9, 9),
      parkWalkMins: Uint8Array.of(6, 6, 6),
      noiseDb: Uint8Array.of(54, 54, 54),
      schoolWalkMins: {},
    };
    const whatMatters = rankWhatMatters(areaFigures, ["quiet", "gym"], "good_any");
    const panel = createPanel(host);
    panel.expand();
    const show = (sortBy: "best" | "commute") => {
      panel.update(makeViewState({ cells, whatMatters, sortBy }));
      return host.querySelector(".shortlist-row__matters")!;
    };
    expect(show("best").textContent).toBe("54 dB, gym 9 min walk");
    // Stress it only while it helps to choose the order.
    expect(show("best").classList.contains("is-primary")).toBe(true);
    expect(show("commute").classList.contains("is-primary")).toBe(false);
    panel.dispose();
  });

  it("stays open beside the details on a wide window, and numbers its areas", () => {
    let numbered: readonly string[] = [];
    const panel = createPanel(host, {
      onNumber: (hexIds) => (numbered = hexIds),
    });
    const cells = sampleCells();
    const show = (patch: Partial<ShortlistPanelViewState>) =>
      panel.update(makeViewState({ cells, ...patch }));
    const rows = () => [...host.querySelectorAll<HTMLElement>(".shortlist-row")];
    show({});
    expect(numbered).toEqual([]);
    panel.expand();
    expect(numbered).toHaveLength(3);

    rows()[1]!.focus();
    rows()[1]!.click();
    const [first, chosen] = numbered;
    const scroll = vi.fn();
    rows()[1]!.scrollIntoView = scroll;
    show({ selectedHexId: chosen, inspectorOpen: true });
    show({ selectedHexId: chosen, inspectorOpen: true });
    expect(panel.isExpanded()).toBe(true);
    expect(document.activeElement).toBe(rows()[1]);
    expect(rows().map((row) => row.ariaCurrent ?? row.getAttribute("aria-current"))).toEqual([
      null,
      "true",
      null,
    ]);
    expect(scroll).toHaveBeenCalledTimes(1);

    // The numbers follow new limits, and go with the list.
    show({ maxCutoffMins: 30, selectedHexId: first });
    expect(numbered.length).toBeLessThan(3);
    show({ mapPickActive: true });
    expect(numbered).toEqual([]);
    show({});
    panel.expand();
    expect(numbered).toHaveLength(3);
    panel.collapse();
    expect(numbered).toEqual([]);
    panel.dispose();
  });

  it("gives each area's place in the list until the details close", () => {
    window.matchMedia = (query) => matchWidth(query, 390);
    let numbered: readonly string[] = [];
    const panel = createPanel(host, {
      onNumber: (hexIds) => (numbered = hexIds),
    });
    const cells = sampleCells();
    const show = (patch: Partial<ShortlistPanelViewState>) =>
      panel.update(makeViewState({ cells, sortBy: "rent", ...patch }));
    show({});
    panel.expand();
    const listed = numbered;
    panel.pickHex(listed[0]!);
    show({ selectedHexId: listed[0] });
    expect(panel.isExpanded()).toBe(false);
    expect(numbered).toEqual(listed);
    expect(panel.getSteps()).toEqual({
      hexId: listed[0],
      name: "Barking",
      rank: 1,
      total: "3 top areas",
      previous: undefined,
      next: { hexId: listed[1], name: "Finsbury Park" },
    });

    // Say which of two areas in one place it is, as the rows do.
    setPlaceFinder(() => "Essex");
    expect(panel.getSteps()).toMatchObject({
      name: "Essex near Barking",
      next: { name: "Essex near Finsbury Park" },
    });
    setPlaceFinder(null);

    // Totals can empty the list for a moment, which must not end this.
    show({ cells: [], selectedHexId: listed[0] });
    expect(panel.getSteps()).toBeUndefined();
    show({ selectedHexId: listed[0] });
    expect(panel.getSteps()?.rank).toBe(1);

    show({});
    expect(numbered).toEqual([]);
    show({ selectedHexId: listed[0] });
    expect(panel.getSteps()).toBeUndefined();
    panel.dispose();
  });

  it("labels the rent, and never shows a wrong total while one is on its way", () => {
    const cells = sampleCells();
    const [barking, finsbury] = cells.map((cell) => cell.h3Index);
    const panel = createPanel(host);
    panel.expand();
    const show = (patch: Partial<ShortlistPanelViewState>) => {
      panel.update(makeViewState({ cells, sortBy: "commute", ...patch }));
      return [...host.querySelectorAll(".shortlist-row__cost")].map((el) =>
        [...el.children].map((fact) => fact.textContent),
      );
    };
    const caption = () =>
      host.querySelector(".shortlist-caption__cost")!.textContent;
    const ilford = ["Not known"];

    const waiting = show({ areaTotals: null });
    expect(waiting).toEqual([
      ["\u2026", "rent \u00a31,950"],
      ilford,
      ["\u2026", "rent \u00a31,400"],
    ]);
    expect(caption()).toBe("Total a month");
    expect(
      show({
        areaTotals: new Map([[finsbury!, 2250]]),
        upTo: new Set([finsbury!]),
      }),
    ).toEqual([
      ["Up to \u00a32,250", "rent \u00a31,950"],
      ilford,
      ["Total not known", "rent \u00a31,400"],
    ]);
    expect(show({ areaTotals: new Map([[barking!, 1700]]) })[2]).toEqual([
      "\u00a31,700",
      "rent \u00a31,400",
    ]);
    expect(show({ totalsUnavailable: true })).toEqual([
      ["\u00a31,950"],
      ilford,
      ["\u00a31,400"],
    ]);
    expect(caption()).toBe("Rent a month");
    panel.dispose();
  });

  it("names every station in a place, and says which one the figures are for", async () => {
    const cells = sampleCells();
    const nearStations = new Map([
      ["finsbury_park", new Set(["barking", "ilford"])],
      ["barking", new Set(["finsbury_park"])],
      ["ilford", new Set(["finsbury_park"])],
    ]);
    const onSelectArea = vi.fn();
    const panel = createPanel(host, { onSelectArea });
    const near = { byStation: nearStations, southBank: new Set<string>() };
    panel.update(
      makeViewState({ cells, nearStations: near, sortBy: "commute" }),
    );
    panel.expand();
    expect(host.querySelectorAll(".shortlist-row")).toHaveLength(1);
    const button = host.querySelector<HTMLElement>(".shortlist-nearby")!;
    expect(button.textContent).toBe("also Ilford, Barking");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    button.click();
    await vi.waitFor(() =>
      expect(button.getAttribute("aria-expanded")).toBe("true"),
    );
    expect(host.querySelector(".shortlist-nearby__all")!.textContent).toBe(
      "Ilford and Barking are nearby. The time and costs here are for Finsbury Park.",
    );
    expect(onSelectArea).not.toHaveBeenCalled();
    button.click();
    await vi.waitFor(() =>
      expect(host.querySelector(".shortlist-nearby__all")).toBeNull(),
    );
    panel.dispose();
  });

  it("closes on Escape without clobbering unrelated window Escape listeners and cleans up on dispose", () => {
    const panel = createPanel(host);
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
    const { panel, update } = createLivePanel(host);

    update({ cells: [], loading: true });
    expect(host.querySelector(".shortlist-toggle")!.textContent).toContain(
      "Top areas",
    );
    expect(host.querySelector(".shortlist-empty")!.textContent).toContain(
      "Updating reachable areas",
    );

    update({ cells: [], loading: false, inspectorOpen: true });
    expect(host.classList.contains("shortlist-panel--inspector-open")).toBe(
      true,
    );
    expect(host.querySelector(".shortlist-toggle")!.textContent).toContain(
      "Top areas (0)",
    );
    expect(host.querySelector(".shortlist-empty")!.textContent).toContain(
      "No areas fit your limits",
    );

    update({ cells: sampleCells(), inspectorOpen: false });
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
    update({ sortBy: "best" });
    expect(bestBtn!.getAttribute("aria-pressed")).toBe("true");
    expect(cheapestBtn!.getAttribute("aria-pressed")).toBe("false");
    expect(fastestBtn!.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    panel.dispose();
  });

  it("turns off Total cost when the data cannot give it, and says why", () => {
    const { panel, update } = createLivePanel(host);
    const total = () =>
      host.querySelector<HTMLButtonElement>('[data-shortlist-sort="total"]')!;
    update({ cells: sampleCells(), totalsUnavailable: true });
    expect(total().disabled).toBe(true);
    expect(total().title).toBe("Total cost unavailable in this snapshot");
    update({ totalsUnavailable: false });
    expect(total().disabled).toBe(false);
    expect(total().title).toBe("");
    panel.dispose();
  });

  it("keeps the list's place when it loses the focused row, or empties for a moment", () => {
    const { panel, update } = createLivePanel(host);
    update({ cells: sampleCells() });
    panel.expand();
    const list = host.querySelector(".shortlist-list")!;
    // Copy Chrome, which goes to the top when it loses the focused row, and
    // can't scroll a hidden list.
    let top = 0;
    const isShown = () => !list.closest("[hidden]");
    Object.defineProperties(list, {
      clientHeight: { get: () => (isShown() ? 100 : 0) },
      scrollTop: {
        get: () => (isShown() ? top : 0),
        set: (next: number) => {
          if (isShown()) top = next;
        },
      },
    });
    list.removeChild = (row) => {
      if (row.contains(document.activeElement)) top = 0;
      return Element.prototype.removeChild.call(list, row) as typeof row;
    };
    const row = [
      ...host.querySelectorAll<HTMLElement>(".shortlist-row"),
    ].find(({ textContent }) => textContent.includes("Barking"))!;
    row.focus();
    list.scrollTop = 37;
    update({
      cells: sampleCells().filter(
        ({ bestStationName }) => bestStationName !== "Barking",
      ),
    });
    expect(row.isConnected).toBe(false);
    expect(list.scrollTop).toBe(37);

    // The list empties while totals load, say, and then comes back.
    host.querySelector<HTMLElement>(".shortlist-row")!.focus();
    update({ cells: [], loading: true });
    update({ cells: sampleCells(), loading: false });
    expect(list.scrollTop).toBe(37);

    // Going back to the top counts too.
    list.scrollTop = 0;
    update({ cells: [] });
    update({ cells: sampleCells() });
    expect(list.scrollTop).toBe(0);
    panel.dispose();
  });

  it("says in words what it searched for", () => {
    const panel = createPanel(host);
    const say = (patch: Partial<ShortlistPanelViewState>) => {
      panel.update(makeViewState({ workplaceLabel: "Bank", ...patch }));
      return host.querySelector(".shortlist-drawer__subtitle")!.textContent;
    };
    expect(say({})).toBe("1-bed within 60 min of Bank on a bad day");
    expect(say({ rentBedrooms: "all" })).toBe(
      "Any size within 60 min of Bank on a bad day",
    );
    expect(say({ coupleMode: true, mode: "p50" })).toBe(
      "1-bed within 60 min of both workplaces on a typical day",
    );
    expect(
      say({
        mode: "scheduled",
        maxRentGbp: 1500,
        maxChanges: 1,
        areaLimitsLabel: "Park within 10 min",
      }),
    ).toBe(
      "1-bed within 60 min of Bank with no delays, rent up to \u00a31,500, up to 1 change. Park within 10 min",
    );

    panel.dispose();
  });

  it("ignores Escape when the panel is hidden", () => {
    const panel = createPanel(host);
    const unrelatedEscape = vi.fn();
    window.addEventListener("keydown", unrelatedEscape);

    try {
      panel.update(makeViewState({ cells: sampleCells() }));
      panel.expand();
      const toggle =
        host.querySelector<HTMLButtonElement>(".shortlist-toggle")!;

      // 1. Root hidden via display: none (e.g. narrow media query) -> Escape passes through.
      host.style.display = "none";
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(unrelatedEscape).toHaveBeenCalledTimes(1);
      host.style.display = "";

      // Expanded details hide only the drawer -> Escape passes through too.
      const drawer = host.querySelector<HTMLElement>(".shortlist-drawer")!;
      drawer.style.visibility = "hidden";
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(unrelatedEscape).toHaveBeenCalledTimes(2);
      drawer.style.visibility = "";

      // 2. Visible again -> Escape collapses and stops propagation normally.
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

    const panel = createPanel(host);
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
    const panel = createPanel(host, {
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
    const panel = createPanel(host, {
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

  it("limits crime, says so beside Tune, and explains an empty list", () => {
    const onSortChange = vi.fn();
    const onMaxCrimeChange = vi.fn();
    const onLoosen = vi.fn();
    const panel = createPanel(host, {
      onSortChange,
      onMaxCrimeChange,
      onLoosen,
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

    // Sort buttons reflect controlled view.sortBy="best".
    const bestBtn = host.querySelector<HTMLButtonElement>(
      '[data-shortlist-sort="best"]',
    )!;
    expect(bestBtn.getAttribute("aria-pressed")).toBe("true");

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

    // Clicking <=50 in controlled mode notifies parent without double-rendering locally
    // until the parent calls panel.update().
    crimeButtons[1]!.click();
    expect(onMaxCrimeChange).toHaveBeenCalledWith(50);
    expect(host.querySelectorAll(".shortlist-row")).toHaveLength(2);

    panel.update(
      makeViewState({
        cells,
        hasCrime: true,
        maxCrimePer1k: 50,
        sortBy: "best",
      }),
    );
    expect(crimeButtons[1]!.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector(".shortlist-caption")!.textContent).toContain(
      "Crime up to 50 per 1,000",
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
      "No areas fit your limits.",
    );
    panel.update(
      makeViewState({ cells: [cells[1]!], maxCrimePer1k: 50, addingBuses: true }),
    );
    expect(host.querySelector(".shortlist-empty")!.textContent).toBe(
      "No areas fit your limits yet.",
    );

    // Offer what would help, and let the app loosen it.
    const settings = { maxCrimePer1k: 80 };
    panel.update(
      makeViewState({
        cells: [cells[1]!],
        maxCrimePer1k: 50,
        looser: { picks: [{ label: "Crime rate up to 80: 1 area", settings }] },
      }),
    );
    host.querySelector<HTMLButtonElement>(".shortlist-empty button")!.click();
    expect(onLoosen).toHaveBeenCalledWith(settings);
    panel.update(
      makeViewState({ cells: [], looser: { picks: [], pair: "commute and rent" } }),
    );
    expect(host.querySelector(".shortlist-empty")!.textContent).toBe(
      "No areas fit your limits.Try loosening your commute and rent limits together.",
    );

    // Clicking Cheapest in controlled mode fires onSortChange("rent") and lets parent update once.
    const cheapestBtn = host.querySelector<HTMLButtonElement>(
      '[data-shortlist-sort="rent"]',
    )!;
    cheapestBtn.click();
    expect(onSortChange).toHaveBeenCalledWith("rent");
    expect(bestBtn.getAttribute("aria-pressed")).toBe("true");
    panel.update(
      makeViewState({
        cells,
        hasCrime: true,
        maxCrimePer1k: null,
        sortBy: "rent",
      }),
    );
    expect(cheapestBtn.getAttribute("aria-pressed")).toBe("true");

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

    panel.dispose();

    // Choosing a limit lists only the areas within it.
    const live = createLivePanel(host);
    live.update({ cells });
    live.panel.expand();
    const cap50 = host.querySelector<HTMLButtonElement>(
      '[data-max-crime="50"]',
    )!;
    cap50.click();
    expect(cap50.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector(".shortlist-caption")!.textContent).toContain(
      "Crime up to 50 per 1,000",
    );
    expect(
      [...host.querySelectorAll(".shortlist-row__station")].map(
        (el) => el.textContent,
      ),
    ).toEqual(["Safe Suburb"]);
    live.panel.dispose();
  });

  it("keeps focus, an open explanation and Tune while new figures arrive", () => {
    const { panel, update } = createLivePanel(host);
    const cells = sampleCells();
    update({ cells, sortBy: "rent" });
    panel.expand();
    const row = (station: string) =>
      [...host.querySelectorAll<HTMLElement>(".shortlist-row")].find((el) =>
        el.textContent!.includes(station),
      )!;
    const rankOf = (el: HTMLElement) =>
      el.querySelector(".shortlist-row__rank")!.textContent;
    const barking = row("Barking");
    barking.focus();
    for (const [sortBy, rank] of [
      ["rent", "1"],
      ["commute", "3"],
      ["rent", "1"],
    ] as const) {
      update({ sortBy });
      expect(rankOf(barking)).toBe(rank);
      expect(document.activeElement).toBe(barking);
    }
    update({ cells: cells.slice(1) });
    expect(row("Barking")).toBeUndefined();

    update({ cells, sortBy: "best" });
    host.querySelector<HTMLElement>(".shortlist-weights__tune")!.click();
    const slider = host.querySelector<HTMLInputElement>(
      '[data-weight-slider="rent"]',
    )!;
    slider.focus();
    update({ weights: { commute: 45, rent: 60, crime: 20 } });
    expect(document.activeElement).toBe(slider);
    expect(slider.value).toBe("60");
    expect(slider.closest("[hidden]")).toBeNull();

    const info = host.querySelector<HTMLElement>(
      ".shortlist-crime-filter .figure-info",
    )!;
    info.click();
    update({ loading: true, cells: [] });
    update({ loading: false, cells });
    expect(document.activeElement).toBe(info);
    expect(document.querySelector(".figure-tip")!.textContent).toBe(notes.crime);
    panel.dispose();
  });

  it("keeps a drag of the sheet going while new figures arrive", () => {
    const { panel, update } = createLivePanel(host);
    update({ cells: sampleCells() });
    panel.expand();
    const drawer = host.querySelector<HTMLElement>(".shortlist-drawer")!;
    const handle = host.querySelector<HTMLElement>(".shortlist-drawer__handle")!;
    handle.style.display = "flex";
    const point = (type: string, clientY: number) =>
      new PointerEvent(type, { bubbles: true, clientY, pointerId: 1 });
    handle.dispatchEvent(point("pointerdown", 300));
    window.dispatchEvent(point("pointermove", 330));
    update({ cells: sampleCells().slice(1), inspectorOpen: true });
    expect(drawer.classList.contains("is-dragging")).toBe(true);
    expect(drawer.style.transform).toBe("translateY(30px)");
    window.dispatchEvent(point("pointermove", 200));
    window.dispatchEvent(point("pointerup", 200));
    expect(drawer.classList.contains("sheet--tall")).toBe(true);
    update({ cells: sampleCells() });
    expect(drawer.classList.contains("sheet--tall")).toBe(true);
    expect(panel.isExpanded()).toBe(true);
    panel.dispose();
  });

  it("ranks Best match using custom weight presets, re-normalises without crime, and falls back to Balanced on all-zero weights", () => {
    const cells: HexCommuteCell[] = [
      // Fast commute, expensive rent, high crime.
      makeCell(51.515, -0.13, {
        bestStationId: "fast_area",
        bestStationName: "Fast Central",
        p90Mins: 12,
        medianRent1BedGbp: 2600,
        crimeRatePer1k: 140,
      }),
      // Cheap rent, slow commute, high crime.
      makeCell(51.539, 0.081, {
        bestStationId: "cheap_area",
        bestStationName: "Cheap Outer",
        p90Mins: 54,
        medianRent1BedGbp: 1300,
        crimeRatePer1k: 130,
      }),
      // Low crime, moderate commute, moderate-high rent.
      makeCell(51.588, -0.02, {
        bestStationId: "safe_area",
        bestStationName: "Safe Leafy",
        p90Mins: 33,
        medianRent1BedGbp: 2150,
        crimeRatePer1k: 30,
      }),
    ];

    const budgetPreset = SHORTLIST_WEIGHT_PRESETS.find(
      (p) => p.id === "budget",
    )!.weights;
    const commutePreset = SHORTLIST_WEIGHT_PRESETS.find(
      (p) => p.id === "commute",
    )!.weights;
    const safetyPreset = SHORTLIST_WEIGHT_PRESETS.find(
      (p) => p.id === "safety",
    )!.weights;

    const byBudget = buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "best",
      weights: budgetPreset,
    });
    expect(byBudget[0]!.stationName).toBe("Cheap Outer");

    const byCommute = buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "best",
      weights: commutePreset,
    });
    expect(byCommute[0]!.stationName).toBe("Fast Central");

    const bySafety = buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "best",
      weights: safetyPreset,
    });
    expect(bySafety[0]!.stationName).toBe("Safe Leafy");

    // Exact 55/45 split preserved for Balanced without crime; proportional re-normalisation for custom weights.
    expect(
      resolveEffectiveShortlistWeights(DEFAULT_SHORTLIST_WEIGHTS, false),
    ).toEqual({
      commute: 0.55,
      rent: 0.45,
      crime: 0,
    });
    const budgetNoCrime = resolveEffectiveShortlistWeights(budgetPreset, false);
    expect(budgetNoCrime.commute).toBeCloseTo(25 / 85, 6);
    expect(budgetNoCrime.rent).toBeCloseTo(60 / 85, 6);
    expect(budgetNoCrime.crime).toBe(0);

    // All-zero weights fall back cleanly to Balanced (both with and without crime).
    expect(
      resolveEffectiveShortlistWeights({ commute: 0, rent: 0, crime: 0 }, true),
    ).toEqual({
      commute: 0.45,
      rent: 0.35,
      crime: 0.2,
    });
    expect(
      resolveEffectiveShortlistWeights(
        { commute: 0, rent: 0, crime: 80 },
        false,
      ),
    ).toEqual({
      commute: 0.55,
      rent: 0.45,
      crime: 0,
    });

    const zeroFallback = buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "best",
      weights: { commute: 0, rent: 0, crime: 0 },
    });
    const defaultBalanced = buildTopAreasShortlist(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "best",
      weights: DEFAULT_SHORTLIST_WEIGHTS,
    });
    expect(zeroFallback.map((a) => a.stationId)).toEqual(
      defaultBalanced.map((a) => a.stationId),
    );
  });

  it("keeps the weights under Tune, for Best match only, and hides Low crime without crime data", () => {
    const onWeightsChange = vi.fn();
    const panel = createPanel(host, {
      onWeightsChange,
    });
    const cells = sampleCells();

    // Hidden when sortBy is "rent" (Cheapest).
    panel.update(
      makeViewState({
        cells,
        sortBy: "rent",
        hasCrime: true,
        weights: DEFAULT_SHORTLIST_WEIGHTS,
      }),
    );
    panel.expand();

    const weightsSection = host.querySelector<HTMLElement>(".shortlist-weights")!;
    const tuneBtn = host.querySelector<HTMLButtonElement>(
      ".shortlist-weights__tune",
    )!;
    const tuning = host.querySelector<HTMLElement>(".shortlist-tuning")!;
    const safetyBtn = host.querySelector<HTMLButtonElement>(
      '[data-weight-preset="safety"]',
    )!;
    const budgetBtn = host.querySelector<HTMLButtonElement>(
      '[data-weight-preset="budget"]',
    )!;
    expect(weightsSection.hidden).toBe(true);

    // Visible when sortBy is "best".
    panel.update(
      makeViewState({
        cells,
        sortBy: "best",
        hasCrime: true,
        weights: DEFAULT_SHORTLIST_WEIGHTS,
      }),
    );
    expect(weightsSection.hidden).toBe(false);
    expect(safetyBtn.hidden).toBe(false);
    expect(safetyBtn.disabled).toBe(false);
    expect(tuning.hidden).toBe(true);
    expect(tuneBtn.getAttribute("aria-expanded")).toBe("false");

    // Clicking Budget invokes onWeightsChange with Budget preset weights.
    budgetBtn.click();
    expect(onWeightsChange).toHaveBeenCalledWith({
      commute: 25,
      rent: 60,
      crime: 15,
    });

    // Expanding Tune reveals the 3 sliders with normalised percentage labels.
    tuneBtn.click();
    expect(tuneBtn.getAttribute("aria-expanded")).toBe("true");
    expect(tuning.hidden).toBe(false);

    const commuteSlider = host.querySelector<HTMLInputElement>(
      '[data-weight-slider="commute"]',
    )!;
    const crimeRow = host.querySelector<HTMLInputElement>(
      '[data-weight-slider="crime"]',
    )!.parentElement!;
    expect(crimeRow.hidden).toBe(false);

    moveSlider(commuteSlider, 80);
    expect(onWeightsChange).toHaveBeenLastCalledWith({
      commute: 80,
      rent: 35,
      crime: 20,
    });

    // Without crime data: Low crime preset and Crime slider row are hidden, and Balanced shows 55%/45%.
    panel.update(
      makeViewState({
        cells,
        sortBy: "best",
        hasCrime: false,
        weights: DEFAULT_SHORTLIST_WEIGHTS,
      }),
    );
    expect(safetyBtn.hidden).toBe(true);
    expect(safetyBtn.disabled).toBe(true);
    expect(crimeRow.hidden).toBe(true);
    const pctValues = [
      ...host.querySelectorAll(".shortlist-weight-row__value"),
    ].map((el) => el.textContent);
    expect(pctValues.slice(0, 2)).toEqual(["55%", "45%"]);

    // Reset collapses Tune and restores Balanced weights.
    panel.reset();
    expect(tuneBtn.getAttribute("aria-expanded")).toBe("false");
    expect(tuning.hidden).toBe(true);

    panel.dispose();
  });

  it("disables Export CSV and Copy list when 0 areas match and triggers export and timed Copy list feedback when populated", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const createObjectURL = vi.fn((_blob: Blob) => "blob:shortlist");
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL: vi.fn() });
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
      function (this: HTMLAnchorElement) {
        downloads.push(this.download);
      },
    );
    const panel = createPanel(host);

    panel.update(makeViewState({ cells: [] }));
    panel.expand();

    const csvBtn = host.querySelector<HTMLButtonElement>(
      '[data-shortlist-export="csv"]',
    )!;
    const mdBtn = host.querySelector<HTMLButtonElement>(
      '[data-shortlist-export="markdown"]',
    )!;
    const statusEl = host.querySelector<HTMLElement>(
      ".shortlist-drawer__footer .sr-only",
    )!;

    expect(csvBtn.disabled).toBe(true);
    expect(mdBtn.disabled).toBe(true);

    panel.update(
      makeViewState({
        cells: sampleCells(),
        hasCrime: false,
        workplaceLabel: "King's Cross",
      }),
    );
    expect(csvBtn.disabled).toBe(false);
    expect(mdBtn.disabled).toBe(false);

    csvBtn.click();
    expect(downloads).toEqual(["london-commute-top-areas-king-s-cross.csv"]);
    expect(await createObjectURL.mock.calls[0]![0].text()).toContain(
      "Rank,Area,Commute (min),Rent (GBP/mo)",
    );

    mdBtn.click();
    await vi.waitFor(() => expect(mdBtn.textContent).toBe("Copied"));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]![0]).toContain(
      "| Rank | Area | Commute (min) | Rent (GBP/mo) |",
    );
    expect(mdBtn.classList.contains("is-copied")).toBe(true);
    expect(statusEl.textContent).toBe("Top areas copied as a Markdown table.");

    vi.advanceTimersByTime(1000);
    expect(mdBtn.textContent).toBe("Copied");
    vi.advanceTimersByTime(1000);
    await vi.waitFor(() => expect(mdBtn.textContent).toBe("Copy list"));
    expect(mdBtn.classList.contains("is-copied")).toBe(false);

    panel.dispose();
    vi.useRealTimers();
  });

  it.each([
    ["first", [0, 1]],
    ["last", [1, 0]],
  ])("reports the latest copy when the earlier one is answered %s", async (_, order) => {
    const answers: (() => void)[] = [];
    // The first copy works, and the second is refused.
    const writeText = () =>
      new Promise<void>((resolve, reject) => {
        const isFirst = answers.length === 0;
        answers.push(isFirst ? resolve : () => reject(new Error("Refused")));
      });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const panel = createPanel(host);
    panel.update(makeViewState({ cells: sampleCells() }));
    const button = host.querySelector<HTMLButtonElement>(
      '[data-shortlist-export="markdown"]',
    )!;
    button.click();
    button.click();
    for (const copy of order) {
      answers[copy]!();
      // Let React draw whatever that answer led to.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const isAnswered = copy === 1 || order[0] === 1;
      expect(button.textContent).toBe(isAnswered ? "Copy failed" : "Copy list");
    }
    expect(host.querySelector('[role="status"].sr-only')!.textContent).toBe(
      "Could not copy Top areas.",
    );
    panel.dispose();
  });
});

it.each([
  ["Top areas", notes.best],
  ["Max crime", notes.crime],
])("explains %s", (label, note) => {
  const root = document.createElement("aside");
  const panel = createPanel(root);
  panel.update(makeViewState());
  // The chart has one of its own too.
  const buttons = [...root.querySelectorAll(".figure-info")];
  expect(buttons).toHaveLength(3);
  expect(
    buttons.find((button) => button.getAttribute("aria-label") === `Explain ${label}`)
      ?.getAttribute("aria-description"),
  ).toBe(note);
  panel.dispose();
});

describe("buildTopAreasShortlist cache", () => {
  const baseOptions: BuildTopAreasShortlistOptions = {
    mode: "p90",
    maxCutoffMins: 60,
    maxRentGbp: null,
    rentBedrooms: "1bed",
    sortBy: "rent",
  };

  /** Two stations with a cheap hex each, so the list is never empty. */
  function makeCells(cheapAt = "ilford"): HexCommuteCell[] {
    return [
      makeCell(51.558, 0.068, {
        bestStationId: "ilford",
        bestStationName: "Ilford",
        medianRent1BedGbp: cheapAt === "ilford" ? 1200 : 1800,
        crimeRatePer1k: 12,
      }),
      makeCell(51.465, -0.135, {
        bestStationId: "brixton",
        bestStationName: "Brixton",
        medianRent1BedGbp: cheapAt === "brixton" ? 1200 : 1800,
        crimeRatePer1k: 12,
      }),
    ];
  }

  /** Build a fully populated baseline and a single-field change for each option. */
  function makeOptionChangeCases(cells: readonly HexCommuteCell[]) {
    const baseline: Required<BuildTopAreasShortlistOptions> = {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: 2000,
      rentBedrooms: "1bed",
      maxCrimePer1k: 20,
      hasCrime: true,
      sortBy: "rent",
      weights: { ...DEFAULT_SHORTLIST_WEIGHTS },
      whatMatters: {
        label: "Quiet streets",
        blend: (score) => score,
        explain: () => "50 dB",
      },
      limit: 8,
      allowedAreas: new Set(cells.map(({ h3Index }) => h3Index)),
      areaTotals: new Map(cells.map(({ h3Index }) => [h3Index, 1800])),
      upTo: new Set([cells[0]!.h3Index]),
      nearStations: {
        byStation: new Map(),
        southBank: new Set(),
      },
    };
    const changes = {
      mode: "p50",
      maxCutoffMins: 30,
      maxRentGbp: 1500,
      rentBedrooms: "2bed",
      maxCrimePer1k: 10,
      hasCrime: false,
      sortBy: "commute",
      weights: { ...baseline.weights },
      whatMatters: { ...baseline.whatMatters! },
      limit: 4,
      allowedAreas: new Set(baseline.allowedAreas),
      areaTotals: new Map(baseline.areaTotals),
      upTo: new Set(baseline.upTo),
      nearStations: {
        byStation: new Map(baseline.nearStations.byStation),
        southBank: new Set(baseline.nearStations.southBank),
      },
    } satisfies {
      readonly [K in keyof BuildTopAreasShortlistOptions]-?: BuildTopAreasShortlistOptions[K];
    };
    return { baseline, changes };
  }

  const allOptionFields = Object.keys(
    makeOptionChangeCases(makeCells()).changes,
  ) as (keyof BuildTopAreasShortlistOptions)[];

  it("keeps the same answer while nothing it reads changes", () => {
    const cells = makeCells();
    const first = buildTopAreasShortlist(cells, baseOptions);
    // A fresh options object, but every value and object is the one kept.
    expect(buildTopAreasShortlist(cells, { ...baseOptions })).toBe(first);
    expect(first.map(({ stationId }) => stationId)).toEqual(["ilford", "brixton"]);
  });

  it("rebuilds when the cells are replaced, even with the same contents", () => {
    const first = buildTopAreasShortlist(makeCells(), baseOptions);
    const again = buildTopAreasShortlist(makeCells(), baseOptions);
    expect(again).not.toBe(first);
    expect(again.map(({ stationId }) => stationId)).toEqual(["ilford", "brixton"]);
  });

  it("rebuilds when the cells array is replaced", () => {
    const cells = makeCells();
    const first = buildTopAreasShortlist(cells, baseOptions);
    const second = buildTopAreasShortlist(makeCells("brixton"), baseOptions);
    expect(second).not.toBe(first);
    expect(second.map(({ stationId }) => stationId)).toEqual(["brixton", "ilford"]);
  });

  it.each(allOptionFields)("rebuilds when option %s changes", (field) => {
    const cells = makeCells();
    const { baseline, changes } = makeOptionChangeCases(cells);
    const primed = buildTopAreasShortlist(cells, baseline);
    expect(buildTopAreasShortlist(cells, { ...baseline })).toBe(primed);
    expect(
      buildTopAreasShortlist(cells, { ...baseline, [field]: changes[field] }),
    ).not.toBe(primed);
  });

  it("keeps both total and rent shortlists warm across alternating redraws", () => {
    const cells = makeCells();
    const totalOptions: BuildTopAreasShortlistOptions = {
      ...baseOptions,
      sortBy: "total",
      areaTotals: null,
    };
    const rentOptions: BuildTopAreasShortlistOptions = {
      ...baseOptions,
      sortBy: "rent",
      areaTotals: null,
    };

    const total = buildTopAreasShortlist(cells, totalOptions);
    const rent = buildTopAreasShortlist(cells, rentOptions);
    expect(total).toEqual([]);
    expect(rent.map(({ stationId }) => stationId)).toEqual([
      "ilford",
      "brixton",
    ]);

    // Alternating redraws (panel asks for total, explainEmpty checks rent)
    // hit cache for both without evicting each other.
    expect(buildTopAreasShortlist(cells, { ...totalOptions })).toBe(total);
    expect(buildTopAreasShortlist(cells, { ...rentOptions })).toBe(rent);
    expect(buildTopAreasShortlist(cells, { ...totalOptions })).toBe(total);

    // A third distinct query evicts the least recently used entry (rent),
    // while keeping the most recently used entry (total) warm.
    buildTopAreasShortlist(cells, { ...baseOptions, sortBy: "commute" });
    expect(buildTopAreasShortlist(cells, { ...totalOptions })).toBe(total);
    expect(buildTopAreasShortlist(cells, { ...rentOptions })).not.toBe(rent);
  });

  it("rebuilds when an option object is replaced with an equal one", () => {
    const cells = makeCells();
    const allowed = new Set(cells.map(({ h3Index }) => h3Index));
    const kept = buildTopAreasShortlist(cells, {
      ...baseOptions,
      allowedAreas: allowed,
    });
    expect(buildTopAreasShortlist(cells, { ...baseOptions, allowedAreas: allowed })).toBe(kept);
    expect(
      buildTopAreasShortlist(cells, {
        ...baseOptions,
        allowedAreas: new Set(allowed),
      }),
    ).not.toBe(kept);
  });
});
