import { describe, expect, it } from "vitest";
import { ASPECT_KEYS, type AspectKey } from "../src/map/areaAspects";
import { STEP_COLOURS } from "../src/map/figureScales";
import {
  BEYOND_CUTOFF_OPACITY,
  buildHexProperties,
  COMMUTE_LEGEND_STOPS,
  computeReachabilitySummary,
  CRIME_LEGEND_STOPS,
  FRAGILITY_LEGEND_STOPS,
  getHexFillColorExpression,
  getHexFillOpacityExpression,
  getHexOutlineColorExpression,
  isWithinCrimeLimit,
  MAX_CRIME_FILTER_OPTIONS,
  NO_CRIME_FILL,
  NO_FRAGILITY_FILL,
  NO_RENT_FILL,
  NO_TOTAL_FILL,
  RENT_EXCLUDED_FILL,
  UNREACHABLE_FILL,
} from "../src/map/hexLayer";
import type { HexFeatureProperties, MapOverlayMode } from "../src/map/hexLayer";
import { compareFigures } from "../src/worker/comparedFigures";
import type { NeighbourhoodSnapshot } from "../src/worker/snapshotClient";
import figurePercentiles from "./figurePercentiles.json";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { OFFICE_HUBS, hubToPinInput } from "../src/worker/types";

const rgb = (hex: string) =>
  [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));

const hexFromRgb = (channels: readonly number[]) =>
  `#${channels
    .map((v) => Math.round(v).toString(16).padStart(2, "0"))
    .join("")}`;

function relativeLuminance(color: readonly number[]): number {
  const [r, g, bl] = color.map((v) =>
    v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
}

/** Evaluate the subset of MapLibre expressions used by hex layer paints. */
function evaluate(expr: unknown, props: HexFeatureProperties): unknown {
  if (!Array.isArray(expr)) return expr;
  const [op, ...args] = expr;
  const value = (arg: unknown) => evaluate(arg, props);
  if (op === "feature-state") {
    return props[args[0] as keyof HexFeatureProperties] ?? null;
  }
  if (op === "!") return !value(args[0]);
  if (op === "==") return value(args[0]) === value(args[1]);
  if (op === "<") return Number(value(args[0])) < Number(value(args[1]));
  if (op === "<=") return Number(value(args[0])) <= Number(value(args[1]));
  if (op === "step") {
    const [input, first, ...steps] = args;
    const x = Number(value(input));
    let color = first;
    for (let i = 0; i < steps.length; i += 2) {
      if (x >= Number(steps[i])) color = steps[i + 1];
    }
    return color;
  }
  if (op === "interpolate") {
    const [, inputExpr, ...stops] = args;
    const x = Number(value(inputExpr));
    const pairs: [number, string][] = [];
    for (let i = 0; i < stops.length - 1; i += 2) {
      pairs.push([Number(stops[i]), String(stops[i + 1])]);
    }
    if (pairs.length === 0) {
      throw new Error("Empty interpolate stops");
    }
    if (x <= pairs[0]![0]) return pairs[0]![1];
    if (x >= pairs.at(-1)![0]) return pairs.at(-1)![1];
    for (let i = 0; i < pairs.length - 1; i += 1) {
      const [x0, c0] = pairs[i]!;
      const [x1, c1] = pairs[i + 1]!;
      if (x === x0) return c0;
      if (x === x1) return c1;
      if (x > x0 && x < x1) {
        const t = (x - x0) / (x1 - x0);
        const rgb0 = rgb(c0);
        const rgb1 = rgb(c1);
        return hexFromRgb(rgb0.map((v, idx) => v + (rgb1[idx]! - v) * t));
      }
    }
    throw new Error(`Unable to interpolate ${x}`);
  }
  if (op !== "case") return expr;
  for (let i = 0; i < args.length - 1; i += 2) {
    if (value(args[i])) return value(args[i + 1]);
  }
  return value(args.at(-1));
}

/** Compute the WCAG contrast ratio of two sRGB colours. */
function contrast(a: readonly number[], b: readonly number[]): number {
  const [low, high] = [a, b].map(relativeLuminance).sort((x, y) => x - y);
  return (high! + 0.05) / (low! + 0.05);
}

describe("hexLayer", () => {
  it("draws nothing for a shape that has no figures", () => {
    const hidden = {} as HexFeatureProperties;
    for (const mode of ["commute", "rent", "total", "crime", "fragility", ...ASPECT_KEYS] as const) {
      expect(evaluate(getHexFillColorExpression(mode), hidden)).toBe("transparent");
      expect(evaluate(getHexFillOpacityExpression(mode), hidden)).toBe(0);
    }
    expect(evaluate(getHexOutlineColorExpression(), hidden)).toBe("transparent");
  });

  const engine = new LondonDemoEngine();
  const kingsCross = OFFICE_HUBS.find((h) => h.id === "kings_cross")!;
  const isochrone = engine.computeIsochrone({
    requestId: 1,
    mode: "p90",
    trip: "morning",
    pinA: hubToPinInput(kingsCross),
    pinB: null,
    maxCutoffMins: 60,
  });

  const drawAspect = (key: AspectKey, aspect: number, maxCutoffMins = 60) => {
    const cell = { ...isochrone.cells[0]!, p90Mins: 40 };
    const [hex] = buildHexProperties([cell], {
      mode: "p90",
      maxCutoffMins,
      maxRentGbp: 4000,
      readAspect: () => aspect,
    });
    return {
      color: evaluate(getHexFillColorExpression(key), hex!),
      opacity: evaluate(getHexFillOpacityExpression(key), hex!),
    };
  };

  it.each([
    ["quiet", "noise", "noiseDb"],
    ["air", "no2", "no2Ugm3X10"],
    ["green", "green", "greenSpacePct"],
    ["parks", "park", "parkWalkMins"],
    ["supermarket", "shop", "supermarketWalkMins"],
    ["gym", "gym", "gymWalkMins"],
    ["schools", "good_any", "schoolWalkMins"],
  ] as const)("colours every figure for %s as its dot is", (key, dot, name) => {
    const unknown = { quiet: 255, green: 255, air: 0 }[key as string];
    // Use real figures, in case a dot depends on the rest of the map.
    const real = figurePercentiles[name];
    const max = Math.max(...real);
    const values = [...real, ...Array.from({ length: max + 1 }, (_, i) => i)];
    const column = Uint16Array.from(values);
    const areas = { [name]: column } as unknown as NeighbourhoodSnapshot;
    const schools =
      key === "schools"
        ? [["good_any", Uint8Array.from(values)] as const]
        : [];
    const wrong = values.filter((value, area) => {
      if (value === unknown) return false;
      const { level } = compareFigures(areas, area, schools)[dot]!;
      return drawAspect(key, value).color !== STEP_COLOURS[level - 1];
    });
    expect([...new Set(wrong)]).toEqual([]);
  });

  it("fades areas beyond the time limit, and marks unknown ones", () => {
    expect(drawAspect("air", -1).color).toBe("#796590");
    expect(drawAspect("air", 50, 30)).toEqual({
      color: STEP_COLOURS[0],
      opacity: BEYOND_CUTOFF_OPACITY.crime,
    });
  });

  it("counts fewer areas on a bad day, or with a rent limit", () => {
    const scheduledSummary = computeReachabilitySummary(
      isochrone.cells,
      "scheduled",
      45,
      4000,
    );
    const p90Summary = computeReachabilitySummary(
      isochrone.cells,
      "p90",
      45,
      4000,
    );
    const budgetedSummary = computeReachabilitySummary(
      isochrone.cells,
      "p90",
      45,
      1800,
    );

    expect(p90Summary.reachableHexes).toBeLessThan(
      scheduledSummary.reachableHexes,
    );
    expect(p90Summary.reachableHexes).toBeGreaterThan(0);

    expect(budgetedSummary.affordableHexes).toBeLessThan(
      p90Summary.affordableHexes,
    );
    expect(budgetedSummary.reachableHexes).toBeLessThanOrEqual(
      p90Summary.reachableHexes,
    );
  });

  it("marks features outside maxRentGbp as withinBudget=false", () => {
    const hexes = buildHexProperties(isochrone.cells, {
      mode: "p50",
      maxCutoffMins: 60,
      maxRentGbp: 1600,
    });

    const overBudget = hexes.filter(
      (f) => f.medianRentGbp > 1600,
    );
    const inBudget = hexes.filter(
      (f) => f.medianRentGbp <= 1600,
    );

    expect(overBudget.length).toBeGreaterThan(0);
    expect(inBudget.length).toBeGreaterThan(0);
    expect(overBudget.every((f) => f.withinBudget === false)).toBe(
      true,
    );
    expect(inBudget.every((f) => f.withinBudget === true)).toBe(
      true,
    );
  });

  it("shows missing rents only when uncapped and never counts them as affordable", () => {
    const cells = [
      {
        ...isochrone.cells[0]!,
        medianRentGbp: 0,
        medianRent1BedGbp: 0,
        medianRent2BedGbp: 0,
        medianRent3BedGbp: 0,
        p90Mins: 23,
      },
    ];
    for (const maxRentGbp of [1900, 4000]) {
      const summary = computeReachabilitySummary(cells, "p90", 60, maxRentGbp);
      expect(summary.affordableHexes).toBe(0);
      expect(summary.reachableHexes).toBe(maxRentGbp === 4000 ? 1 : 0);
      const data = buildHexProperties(cells, { mode: "p90", maxCutoffMins: 60, maxRentGbp });
      expect(data[0]?.withinBudget).toBe(maxRentGbp === 4000);
    }
  });

  it("keeps unreachable, beyond-cutoff, rent-excluded and missing-rent cells distinct", () => {
    const base = isochrone.cells[0]!;
    const feature = (
      p90Mins: number | null,
      rentGbp: number,
      cap = 4000,
      areaTotals: ReadonlyMap<string, number> | null = null,
    ) =>
      buildHexProperties(
        [
          {
            ...base,
            p90Mins,
            medianRentGbp: rentGbp,
            medianRent1BedGbp: rentGbp,
          },
        ],
        {
          mode: "p90",
          maxCutoffMins: 60,
          maxRentGbp: cap,
          areaTotals,
        },
      )[0]!;
    const paint = (overlay: MapOverlayMode, props: HexFeatureProperties) => ({
      color: evaluate(getHexFillColorExpression(overlay), props),
      opacity: evaluate(getHexFillOpacityExpression(overlay), props),
      outline: evaluate(getHexOutlineColorExpression(), props),
    });

    // Only genuinely unreachable cells (active === null) receive UNREACHABLE_FILL.
    for (const overlay of ["commute", "rent"] as const) {
      for (const cell of [
        feature(null, 1500),
        feature(null, 0),
        feature(null, 3000, 1900),
      ]) {
        expect(paint(overlay, cell)).toEqual(UNREACHABLE_FILL);
      }
      // Zero-minute cells are routable (activeMins === 0), not unreachable (< 0).
      const zeroMin = paint(overlay, feature(0, 1500));
      const withinCutoff = paint(overlay, feature(30, 1500));
      expect(zeroMin).not.toEqual(UNREACHABLE_FILL);
      expect(zeroMin.color).not.toBe(UNREACHABLE_FILL.color);
      expect(zeroMin.opacity).toBe(withinCutoff.opacity);
      expect(zeroMin.outline).toBe("rgba(255, 255, 255, 0.28)");

      expect(paint(overlay, feature(30, 3000, 1900))).toEqual(
        RENT_EXCLUDED_FILL,
      );
      expect(paint(overlay, feature(75, 3000, 1900))).toEqual(
        RENT_EXCLUDED_FILL,
      );
    }

    // Missing rent stays distinct in rent mode, dimming beyond the cutoff.
    expect(paint("rent", feature(30, 0))).toEqual(NO_RENT_FILL);
    expect(paint("rent", feature(30, 0, 1900))).toEqual(NO_RENT_FILL);
    expect(paint("rent", feature(61, 0))).toEqual({
      color: NO_RENT_FILL.color,
      opacity: BEYOND_CUTOFF_OPACITY.rent,
      outline: NO_RENT_FILL.outline,
    });
    expect(paint("rent", feature(61, 0, 1900))).toEqual({
      color: NO_RENT_FILL.color,
      opacity: BEYOND_CUTOFF_OPACITY.rent,
      outline: NO_RENT_FILL.outline,
    });
    expect(paint("commute", feature(30, 0, 1900))).toEqual(RENT_EXCLUDED_FILL);
    expect(paint("commute", feature(61, 0, 1900))).toEqual(RENT_EXCLUDED_FILL);

    // Known totals use their own scale, and unknown ones never look cheap.
    const total = (gbp: number) => new Map([[base.h3Index, gbp]]);
    const noTotal = new Map<string, number>();
    for (const [gbp, color] of [
      [1500, STEP_COLOURS[0]],
      [2000, STEP_COLOURS[1]],
      [2400, STEP_COLOURS[2]],
      [4000, STEP_COLOURS[4]],
    ] as const) {
      const cell = feature(30, 1500, 4000, total(gbp));
      expect(cell.totalGbp).toBe(gbp);
      expect(paint("total", cell)).toEqual({ ...NO_TOTAL_FILL, color });
    }
    const unknown = feature(30, 1500, 4000, noTotal);
    expect(unknown.totalGbp).toBe(0);
    expect(paint("total", unknown)).toEqual(NO_TOTAL_FILL);
    expect(paint("total", feature(61, 1500, 4000, noTotal))).toEqual({
      ...NO_TOTAL_FILL,
      opacity: BEYOND_CUTOFF_OPACITY.total,
    });
    for (const totals of [total(2000), noTotal]) {
      expect(paint("total", feature(null, 1500, 4000, totals))).toEqual(
        UNREACHABLE_FILL,
      );
      expect(paint("total", feature(30, 3000, 1900, totals))).toEqual(
        RENT_EXCLUDED_FILL,
      );
    }

    // Commute colours stay until the totals are worked out.
    for (const mins of [10, 30, 75]) {
      const waiting = feature(mins, 1500);
      expect(waiting.totalGbp).toBe(-1);
      expect(paint("total", waiting).color).toBe(
        paint("commute", waiting).color,
      );
    }

    // Routable cells beyond maxCutoffMins keep the progressive red/crimson ramp
    // at BEYOND_CUTOFF_OPACITY with the light outline instead of turning grey.
    const beyond61 = paint("commute", feature(61, 1500));
    const beyond75 = paint("commute", feature(75, 1500));
    const beyond90 = paint("commute", feature(90, 1500));
    for (const cellPaint of [beyond61, beyond75, beyond90]) {
      expect(cellPaint.opacity).toBe(BEYOND_CUTOFF_OPACITY.commute);
      expect(cellPaint.outline).toBe(RENT_EXCLUDED_FILL.outline);
      expect(cellPaint.color).not.toBe(UNREACHABLE_FILL.color);
    }
    expect(beyond75.color).toBe(STEP_COLOURS[4]);
    expect(beyond90.color).toBe("#660f26");
    expect(new Set([beyond61.color, beyond75.color, beyond90.color]).size).toBe(
      3,
    );
    expect(relativeLuminance(rgb(String(beyond61.color)))).toBeGreaterThan(
      relativeLuminance(rgb(String(beyond75.color))),
    );
    expect(relativeLuminance(rgb(String(beyond75.color)))).toBeGreaterThan(
      relativeLuminance(rgb(String(beyond90.color))),
    );

    // Beyond-cutoff cells in rent mode preserve the rent ramp colour at softer opacity.
    const withinRent = paint("rent", feature(30, 2250));
    const beyondRent = paint("rent", feature(75, 2250));
    expect(beyondRent.color).toBe(withinRent.color);
    expect(beyondRent.opacity).toBe(BEYOND_CUTOFF_OPACITY.rent);
    expect(beyondRent.outline).toBe(RENT_EXCLUDED_FILL.outline);

    // Composite over the mean colour measured on the muted OSM basemap.
    const basemap = [213, 212, 208];
    const shown = (fill: { color: unknown; opacity: unknown }) =>
      rgb(String(fill.color)).map(
        (v, i) =>
          v * Number(fill.opacity) + basemap[i]! * (1 - Number(fill.opacity)),
      );
    const dist = (a: readonly number[], b: readonly number[]) =>
      Math.hypot(...a.map((v, i) => v - b[i]!));
    const unreachable = shown(UNREACHABLE_FILL);
    const excluded = shown(RENT_EXCLUDED_FILL);
    expect(contrast(unreachable, basemap)).toBeGreaterThan(1.6);
    expect(contrast(excluded, basemap)).toBeGreaterThan(1.15);
    expect(contrast(unreachable, excluded)).toBeGreaterThan(1.3);

    for (const overlay of ["commute", "rent"] as const) {
      const rules = getHexFillColorExpression(overlay).at(-1) as unknown[];
      const ramp = rules.at(-1) as unknown[];
      const vividOpacity = evaluate(
        getHexFillOpacityExpression(overlay),
        feature(30, 1500),
      );
      const beyondOpacity = evaluate(
        getHexFillOpacityExpression(overlay),
        feature(75, 1500),
      );
      expect(beyondOpacity).toBe(BEYOND_CUTOFF_OPACITY[overlay]);
      expect(Number(vividOpacity)).toBeGreaterThan(Number(beyondOpacity));

      const colors = ramp.filter((v) => typeof v === "string" && v[0] === "#");
      expect(colors.length).toBeGreaterThan(4);
      for (const color of [...colors, NO_RENT_FILL.color]) {
        const vivid = shown({ color, opacity: vividOpacity });
        const beyond = shown({ color, opacity: beyondOpacity });
        for (const muted of [unreachable, excluded]) {
          expect(dist(muted, vivid)).toBeGreaterThan(25);
        }
        // Pale yellow fades the least, as it is the nearest to the base map.
        expect(dist(vivid, beyond)).toBeGreaterThan(33);
      }
    }

    // Beyond-cutoff commute ramp stops stay clearly separated from both grey states.
    for (const beyondPaint of [beyond61, beyond75, beyond90]) {
      const beyond = shown(beyondPaint);
      expect(dist(beyond, unreachable)).toBeGreaterThan(40);
      expect(dist(beyond, excluded)).toBeGreaterThan(60);
    }

    // Sample every whole pound across the continuous rent ramp plus missing-rent
    // so beyond-cutoff cells stay distinct from rent-excluded and vivid fills.
    const rentSamples = [0];
    for (let rentGbp = 1250; rentGbp <= 3350; rentGbp += 1) {
      rentSamples.push(rentGbp);
    }
    for (const rentGbp of rentSamples) {
      const vivid = shown(paint("rent", feature(30, rentGbp)));
      const beyond = shown(paint("rent", feature(75, rentGbp)));
      expect(dist(beyond, excluded)).toBeGreaterThan(25);
      expect(dist(vivid, beyond)).toBeGreaterThan(35);
    }
  });

  it("aligns COMMUTE_LEGEND_STOPS 1:1 with the commute fill ramp and separates 15m, 30m, and 45m", () => {
    const base = isochrone.cells[0]!;
    const colorExpr = getHexFillColorExpression("commute");
    const opacityExpr = getHexFillOpacityExpression("commute");
    const propsAt = (mins: number): HexFeatureProperties =>
      buildHexProperties([{ ...base, p90Mins: mins }], {
        mode: "p90",
        maxCutoffMins: 90,
        maxRentGbp: 4000,
      })[0]!;

    const legendMarks = [
      { label: "15 min", mins: 15 },
      { label: "30 min", mins: 30 },
      { label: "45 min", mins: 45 },
      { label: "60 min", mins: 60 },
      { label: "75+ min", mins: 75 },
    ] as const;

    expect(COMMUTE_LEGEND_STOPS.map((s) => s.label)).toEqual(
      legendMarks.map((m) => m.label),
    );

    const evaluatedAt = new Map<number, string>();
    for (const { label, mins } of legendMarks) {
      const legendStop = COMMUTE_LEGEND_STOPS.find((s) => s.label === label)!;
      const evaluated = String(evaluate(colorExpr, propsAt(mins)));
      expect(evaluated).toBe(legendStop.color);
      evaluatedAt.set(mins, evaluated);
    }

    // Keep two-hour journeys apart from 90-minute ones.
    expect(evaluate(colorExpr, propsAt(120))).not.toBe(
      evaluate(colorExpr, propsAt(90)),
    );

    // Composite over the mean muted basemap colour at the commute fill opacity.
    const basemap = [213, 212, 208];
    const opacity = Number(evaluate(opacityExpr, propsAt(30)));
    const composited = (hex: string) =>
      rgb(hex).map((v, i) => v * opacity + basemap[i]! * (1 - opacity));
    const dist = (aHex: string, bHex: string) => {
      const a = composited(aHex);
      const b = composited(bHex);
      return Math.hypot(...a.map((v, i) => v - b[i]!));
    };

    expect(
      dist(evaluatedAt.get(15)!, evaluatedAt.get(30)!),
    ).toBeGreaterThanOrEqual(65);
    expect(
      dist(evaluatedAt.get(30)!, evaluatedAt.get(45)!),
    ).toBeGreaterThanOrEqual(90);
  });

  it("treats maxRentGbp >= 4000 as uncapped so >\u00a34,000/mo hexes stay included", () => {
    const baseCell = isochrone.cells[0]!;
    const luxuryCell = {
      ...baseCell,
      scheduledMins: 25,
      p50Mins: 28,
      p90Mins: 32,
      medianRentGbp: 4850,
      medianRent1BedGbp: 4150,
    };

    const uncappedHexes = buildHexProperties([luxuryCell], {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: 4000,
    });
    expect(uncappedHexes[0]?.withinBudget).toBe(true);

    const uncappedSummary = computeReachabilitySummary(
      [luxuryCell],
      "p90",
      60,
      4000,
    );
    expect(uncappedSummary.affordableHexes).toBe(1);
    expect(uncappedSummary.reachableHexes).toBe(1);

    const cappedHexes = buildHexProperties([luxuryCell], {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: 3900,
    });
    expect(cappedHexes[0]?.withinBudget).toBe(false);

    const cappedSummary = computeReachabilitySummary(
      [luxuryCell],
      "p90",
      60,
      3900,
    );
    expect(cappedSummary.affordableHexes).toBe(0);
    expect(cappedSummary.reachableHexes).toBe(0);
  });

  it("switches active rent and budget filtering across bedroom bands without falling back to all", () => {
    const baseCell = isochrone.cells[0]!;
    const cell = {
      ...baseCell,
      scheduledMins: 20,
      p50Mins: 22,
      p90Mins: 25,
      medianRentGbp: 2200,
      medianRent1BedGbp: 1700,
      medianRent2BedGbp: 2300,
      medianRent3BedGbp: 3000,
    };

    const expectations = [
      { band: "1bed" as const, rent: 1700, inBudgetAt2250: true },
      { band: "all" as const, rent: 2200, inBudgetAt2250: true },
      { band: "2bed" as const, rent: 2300, inBudgetAt2250: false },
      { band: "3bed" as const, rent: 3000, inBudgetAt2250: false },
    ];

    for (const { band, rent, inBudgetAt2250 } of expectations) {
      const hexes = buildHexProperties([cell], {
        mode: "p90",
        maxCutoffMins: 60,
        maxRentGbp: 2250,
        rentBedrooms: band,
      });
      const props = hexes[0]!;
      expect(props.medianRentGbp).toBe(rent);
      expect(props.rentBedrooms).toBe(band);
      expect(props.withinBudget).toBe(inBudgetAt2250);

      const summary = computeReachabilitySummary([cell], "p90", 60, 2250, band);
      expect(summary.affordableHexes).toBe(inBudgetAt2250 ? 1 : 0);
      expect(summary.reachableHexes).toBe(inBudgetAt2250 ? 1 : 0);
    }

    // Legacy v1 cell with 0 for 1-bed must report 0 (not substitute all-sizes 2200).
    const v1Cell = {
      ...cell,
      medianRent1BedGbp: 0,
      medianRent2BedGbp: 0,
      medianRent3BedGbp: 0,
    };
    const v1Hexes = buildHexProperties([v1Cell], {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: 4000,
      rentBedrooms: "1bed",
    });
    expect(v1Hexes[0]!.medianRentGbp).toBe(0);
    expect(
      computeReachabilitySummary([v1Cell], "p90", 60, 4000, "1bed")
        .affordableHexes,
    ).toBe(0);
  });

  it("forwards cell accessMode into hexagon properties", () => {
    const baseCell = isochrone.cells[0]!;
    const { accessMode: _omitted, ...withoutAccessMode } = baseCell;
    const hexes = buildHexProperties(
      [
        { ...withoutAccessMode, accessMode: "walk" },
        { ...withoutAccessMode, accessMode: "cycle" },
        withoutAccessMode,
      ],
      {
        mode: "p90",
        maxCutoffMins: 60,
        maxRentGbp: 4000,
      },
    );

    expect(hexes[0]?.accessMode).toBe("walk");
    expect(hexes[1]?.accessMode).toBe("cycle");
    expect(hexes[2]?.accessMode).toBeUndefined();
  });

  it("renders crime overlay ramp, NO_CRIME_FILL, beyond-cutoff dimming, and perceptual separation", () => {
    const base = isochrone.cells[0]!;
    const feature = (
      p90Mins: number | null,
      crimeRatePer1k: number | undefined,
      rentGbp = 1500,
      cap = 4000,
    ) =>
      buildHexProperties(
        [
          {
            ...base,
            p90Mins,
            medianRentGbp: rentGbp,
            medianRent1BedGbp: rentGbp,
            crimeRatePer1k,
          },
        ],
        {
          mode: "p90",
          maxCutoffMins: 60,
          maxRentGbp: cap,
        },
      )[0]!;
    const paint = (props: HexFeatureProperties) => ({
      color: evaluate(getHexFillColorExpression("crime"), props),
      opacity: evaluate(getHexFillOpacityExpression("crime"), props),
      outline: evaluate(getHexOutlineColorExpression(), props),
    });

    // Missing crime rate maps to 0 on feature properties and NO_CRIME_FILL on map.
    expect(feature(30, undefined).crimeRatePer1k).toBe(0);
    expect(paint(feature(30, 0))).toEqual(NO_CRIME_FILL);
    expect(paint(feature(75, 0))).toEqual({
      color: NO_CRIME_FILL.color,
      opacity: BEYOND_CUTOFF_OPACITY.crime,
      outline: NO_CRIME_FILL.outline,
    });

    // Unreachable and rent-excluded cells keep their shared muted states.
    expect(paint(feature(null, 80))).toEqual(UNREACHABLE_FILL);
    expect(paint(feature(null, 0))).toEqual(UNREACHABLE_FILL);
    expect(paint(feature(30, 80, 3000, 1900))).toEqual(RENT_EXCLUDED_FILL);
    expect(paint(feature(30, 0, 3000, 1900))).toEqual(RENT_EXCLUDED_FILL);

    // The key's colours are the map's, from the first rate in each step.
    expect([0.1, 40, 60, 80, 110].map((rate) => paint(feature(30, rate)).color))
      .toEqual(CRIME_LEGEND_STOPS.map(({ color }) => color));
    expect(paint(feature(30, 39.9)).color).toBe(CRIME_LEGEND_STOPS[0]!.color);

    // Continuous ramp + NO_CRIME_FILL separation over muted OSM basemap.
    const basemap = [213, 212, 208];
    const shown = (fill: { color: unknown; opacity: unknown }) =>
      rgb(String(fill.color)).map(
        (v, i) =>
          v * Number(fill.opacity) + basemap[i]! * (1 - Number(fill.opacity)),
      );
    const dist = (a: readonly number[], b: readonly number[]) =>
      Math.hypot(...a.map((v, i) => v - b[i]!));
    const unreachable = shown(UNREACHABLE_FILL);
    const excluded = shown(RENT_EXCLUDED_FILL);

    const samples = [0];
    for (let rate = 25; rate <= 160; rate += 1) {
      samples.push(rate);
    }
    for (const rate of samples) {
      const vivid = shown(paint(feature(30, rate)));
      const beyond = shown(paint(feature(75, rate)));
      expect(dist(vivid, unreachable)).toBeGreaterThan(25);
      expect(dist(vivid, excluded)).toBeGreaterThan(25);
      expect(dist(vivid, beyond)).toBeGreaterThan(35);
      expect(dist(beyond, excluded)).toBeGreaterThan(25);
    }
  });

  it("computes fragilityMins and renders fragility ramp, NO_FRAGILITY_FILL, beyond-cutoff dimming, and perceptual separation", () => {
    const base = isochrone.cells[0]!;
    const feature = (
      scheduledMins: number | null,
      p90Mins: number | null,
      mode: "p50" | "p90" = "p90",
      p50Mins: number | null = 30,
      rentGbp = 1500,
      cap = 4000,
    ) =>
      buildHexProperties(
        [
          {
            ...base,
            scheduledMins,
            p90Mins,
            p50Mins,
            medianRentGbp: rentGbp,
            medianRent1BedGbp: rentGbp,
          },
        ],
        {
          mode,
          maxCutoffMins: 60,
          maxRentGbp: cap,
        },
      )[0]!;
    const paint = (props: HexFeatureProperties) => ({
      color: evaluate(getHexFillColorExpression("fragility"), props),
      opacity: evaluate(getHexFillOpacityExpression("fragility"), props),
      outline: evaluate(getHexOutlineColorExpression(), props),
    });

    // fragilityMins = max(0, p90 - scheduled) or -1 when either is missing.
    expect(feature(25, 38).fragilityMins).toBe(13);
    expect(feature(25, 25).fragilityMins).toBe(0);
    expect(feature(30, 28).fragilityMins).toBe(0);
    expect(feature(null, 30).fragilityMins).toBe(-1);
    expect(feature(25, null).fragilityMins).toBe(-1);

    // Routable cell (only P50 known) with missing fragility gets NO_FRAGILITY_FILL.
    expect(paint(feature(null, null, "p50", 30))).toEqual(
      NO_FRAGILITY_FILL,
    );
    expect(paint(feature(null, null, "p50", 75))).toEqual({
      color: NO_FRAGILITY_FILL.color,
      opacity: BEYOND_CUTOFF_OPACITY.fragility,
      outline: NO_FRAGILITY_FILL.outline,
    });

    // Unreachable and rent-excluded cells keep their shared muted states.
    expect(paint(feature(25, null, "p90"))).toEqual(UNREACHABLE_FILL);
    expect(paint(feature(20, 35, "p90", 30, 3000, 1900))).toEqual(
      RENT_EXCLUDED_FILL,
    );
    expect(paint(feature(null, null, "p50", 30, 3000, 1900))).toEqual(
      RENT_EXCLUDED_FILL,
    );

    // Legend stops align 1:1 with the fill colour expression.
    const legendSpreads = [
      { label: "0 min", spread: 0 },
      { label: "5 min", spread: 5 },
      { label: "10 min", spread: 10 },
      { label: "15 min", spread: 15 },
      { label: "25+ min", spread: 25 },
    ] as const;
    expect(FRAGILITY_LEGEND_STOPS.map((s) => s.label)).toEqual(
      legendSpreads.map((m) => m.label),
    );
    for (const { label, spread } of legendSpreads) {
      const stop = FRAGILITY_LEGEND_STOPS.find((s) => s.label === label)!;
      expect(paint(feature(20, 20 + spread)).color).toBe(stop.color);
    }

    // Continuous ramp + NO_FRAGILITY_FILL separation over muted OSM basemap.
    const basemap = [213, 212, 208];
    const shown = (fill: { color: unknown; opacity: unknown }) =>
      rgb(String(fill.color)).map(
        (v, i) =>
          v * Number(fill.opacity) + basemap[i]! * (1 - Number(fill.opacity)),
      );
    const dist = (a: readonly number[], b: readonly number[]) =>
      Math.hypot(...a.map((v, i) => v - b[i]!));
    const unreachable = shown(UNREACHABLE_FILL);
    const excluded = shown(RENT_EXCLUDED_FILL);

    for (let spread = 0; spread <= 25; spread += 1) {
      const vivid = shown(paint(feature(20, 20 + spread)));
      const beyond = shown(paint(feature(65, 65 + spread)));
      expect(dist(vivid, unreachable)).toBeGreaterThan(25);
      expect(dist(vivid, excluded)).toBeGreaterThan(25);
      expect(dist(vivid, beyond)).toBeGreaterThan(33);
      expect(dist(beyond, excluded)).toBeGreaterThan(25);
    }
    const noDataVivid = shown(paint(feature(null, null, "p50", 30)));
    const noDataBeyond = shown(paint(feature(null, null, "p50", 75)));
    expect(dist(noDataVivid, unreachable)).toBeGreaterThan(25);
    expect(dist(noDataVivid, excluded)).toBeGreaterThan(25);
    expect(dist(noDataVivid, noDataBeyond)).toBeGreaterThan(35);
  });

  it("applies maxCrimePer1k across hexagon properties, map styling, and reachability summary, and no-ops when hasCrime is false", () => {
    expect(MAX_CRIME_FILTER_OPTIONS).toEqual([50, 80, 110]);
    expect(isWithinCrimeLimit(45, 50, true)).toBe(true);
    expect(isWithinCrimeLimit(50, 50, true)).toBe(true);
    expect(isWithinCrimeLimit(51, 50, true)).toBe(false);
    expect(isWithinCrimeLimit(0, 50, true)).toBe(false);
    expect(isWithinCrimeLimit(undefined, 50, true)).toBe(false);
    expect(isWithinCrimeLimit(0, 50, false)).toBe(true);
    expect(isWithinCrimeLimit(200, 50, false)).toBe(true);
    expect(isWithinCrimeLimit(200, null, true)).toBe(true);

    const base = isochrone.cells[0]!;
    const cells = [
      {
        ...base,
        h3Index: isochrone.cells[0]!.h3Index,
        scheduledMins: 25,
        p50Mins: 28,
        p90Mins: 32,
        medianRentGbp: 1800,
        medianRent1BedGbp: 1600,
        crimeRatePer1k: 45,
      },
      {
        ...base,
        h3Index: isochrone.cells[1]!.h3Index,
        scheduledMins: 25,
        p50Mins: 28,
        p90Mins: 32,
        medianRentGbp: 1800,
        medianRent1BedGbp: 1600,
        crimeRatePer1k: 95,
      },
      {
        ...base,
        h3Index: isochrone.cells[2]!.h3Index,
        scheduledMins: 25,
        p50Mins: 28,
        p90Mins: 32,
        medianRentGbp: 1800,
        medianRent1BedGbp: 1600,
        crimeRatePer1k: 0,
      },
    ];

    const filteredHexes = buildHexProperties(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: 4000,
      maxCrimePer1k: 80,
      hasCrime: true,
    });
    expect(filteredHexes.map((f) => f.withinBudget)).toEqual([
      true,
      false,
      false,
    ]);

    // Crime-excluded cells render with the same muted excluded fill as rent-excluded hexes.
    for (const overlay of ["commute", "rent", "crime", "fragility"] as const) {
      const highCrimeProps = filteredHexes[1]!;
      expect({
        color: evaluate(getHexFillColorExpression(overlay), highCrimeProps),
        opacity: evaluate(getHexFillOpacityExpression(overlay), highCrimeProps),
        outline: evaluate(getHexOutlineColorExpression(), highCrimeProps),
      }).toEqual(RENT_EXCLUDED_FILL);
    }

    const filteredSummary = computeReachabilitySummary(
      cells,
      "p90",
      60,
      4000,
      "1bed",
      80,
      true,
    );
    expect(filteredSummary.totalHexes).toBe(3);
    expect(filteredSummary.reachableHexes).toBe(1);
    expect(filteredSummary.affordableHexes).toBe(1);

    // When hasCrime is false, maxCrimePer1k is ignored in hexagon properties and the summary.
    const noCrimeHexes = buildHexProperties(cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: 4000,
      maxCrimePer1k: 50,
      hasCrime: false,
    });
    expect(noCrimeHexes.every((f) => f.withinBudget)).toBe(
      true,
    );

    const noCrimeSummary = computeReachabilitySummary(
      cells,
      "p90",
      60,
      4000,
      "1bed",
      50,
      false,
    );
    expect(noCrimeSummary.reachableHexes).toBe(3);
    expect(noCrimeSummary.affordableHexes).toBe(3);
  });

  it("mutes crime-excluded missing-rent cells on the rent overlay while keeping within-limit missing-rent cells in NO_RENT_FILL", () => {
    const base = isochrone.cells[0]!;
    const missingRentCells = [
      {
        ...base,
        h3Index: isochrone.cells[0]!.h3Index,
        p90Mins: 30,
        medianRentGbp: 0,
        medianRent1BedGbp: 0,
        crimeRatePer1k: 140,
      },
      {
        ...base,
        h3Index: isochrone.cells[1]!.h3Index,
        p90Mins: 30,
        medianRentGbp: 0,
        medianRent1BedGbp: 0,
        crimeRatePer1k: 50,
      },
    ];

    const hexes = buildHexProperties(missingRentCells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: 4000,
      maxCrimePer1k: 80,
      hasCrime: true,
    });

    const excludedMissingRent = hexes[0]!;
    const allowedMissingRent = hexes[1]!;
    expect(excludedMissingRent.withinAreaLimits).toBe(false);
    expect(allowedMissingRent.withinAreaLimits).toBe(true);

    const paintRent = (props: HexFeatureProperties) => ({
      color: evaluate(getHexFillColorExpression("rent"), props),
      opacity: evaluate(getHexFillOpacityExpression("rent"), props),
      outline: evaluate(getHexOutlineColorExpression(), props),
    });

    expect(paintRent(excludedMissingRent)).toEqual(RENT_EXCLUDED_FILL);
    expect(paintRent(allowedMissingRent)).toEqual(NO_RENT_FILL);
  });
});
