import { describe, expect, it } from "vitest";
import {
  buildHexGeoJson,
  computeReachabilitySummary,
  getHexFillColorExpression,
  NO_RENT_COLOR,
} from "../src/map/hexLayer";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { OFFICE_HUBS, hubToPinInput } from "../src/worker/types";

describe("hexLayer", () => {
  const engine = new LondonDemoEngine();
  const kingsCross = OFFICE_HUBS.find((h) => h.id === "kings_cross")!;
  const isochrone = engine.computeIsochrone({
    requestId: 1,
    mode: "p90",
    pinA: hubToPinInput(kingsCross),
    pinB: null,
    maxCutoffMins: 60,
  });

  it("generates closed GeoJSON polygons with [lng, lat] coordinate ordering", () => {
    const sample = isochrone.cells.slice(0, 25);
    const geojson = buildHexGeoJson(sample, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: 2500,
    });

    expect(geojson.type).toBe("FeatureCollection");
    expect(geojson.features.length).toBe(sample.length);

    for (const feature of geojson.features) {
      expect(feature.geometry.type).toBe("Polygon");
      const ring = feature.geometry.coordinates[0];
      expect(ring).toBeDefined();
      expect(ring!.length).toBe(7);

      const first = ring![0]!;
      const last = ring![ring!.length - 1]!;
      expect(first[0]).toBe(last[0]);
      expect(first[1]).toBe(last[1]);

      // Verify [lng, lat] order for Greater London / South East coordinates.
      for (const [lng, lat] of ring!) {
        expect(lng).toBeGreaterThan(-1.5);
        expect(lng).toBeLessThan(0.8);
        expect(lat).toBeGreaterThan(51.0);
        expect(lat).toBeLessThan(52.1);
      }
    }
  });

  it("applies rent-band filtering and computes contraction delta vs Scheduled", () => {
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

    expect(scheduledSummary.deltaHexesVsScheduled).toBe(0);
    expect(scheduledSummary.deltaPctVsScheduled).toBe(0);

    expect(p90Summary.reachableHexes).toBeLessThan(
      scheduledSummary.reachableHexes,
    );
    expect(p90Summary.deltaHexesVsScheduled).toBeLessThan(0);
    expect(p90Summary.deltaPctVsScheduled).toBeLessThan(0);
    expect(p90Summary.reachableAreaKm2).toBeGreaterThan(0);

    expect(budgetedSummary.affordableHexes).toBeLessThan(
      p90Summary.affordableHexes,
    );
    expect(budgetedSummary.reachableHexes).toBeLessThanOrEqual(
      p90Summary.reachableHexes,
    );
  });

  it("marks features outside maxRentGbp as withinBudget=false", () => {
    const geojson = buildHexGeoJson(isochrone.cells, {
      mode: "p50",
      maxCutoffMins: 60,
      maxRentGbp: 1600,
    });

    const overBudget = geojson.features.filter(
      (f) => f.properties.medianRentGbp > 1600,
    );
    const inBudget = geojson.features.filter(
      (f) => f.properties.medianRentGbp <= 1600,
    );

    expect(overBudget.length).toBeGreaterThan(0);
    expect(inBudget.length).toBeGreaterThan(0);
    expect(overBudget.every((f) => f.properties.withinBudget === false)).toBe(
      true,
    );
    expect(inBudget.every((f) => f.properties.withinBudget === true)).toBe(
      true,
    );
  });

  it("shows missing rents only when uncapped and never counts them as affordable", () => {
    const cells = [{ ...isochrone.cells[0]!, medianRentGbp: 0, p90Mins: 23 }];
    for (const maxRentGbp of [1900, 4000]) {
      const summary = computeReachabilitySummary(cells, "p90", 60, maxRentGbp);
      expect(summary.affordableHexes).toBe(0);
      expect(summary.reachableHexes).toBe(maxRentGbp === 4000 ? 1 : 0);
      const data = buildHexGeoJson(cells, { mode: "p90", maxCutoffMins: 60, maxRentGbp });
      expect(data.features[0]?.properties.withinBudget).toBe(maxRentGbp === 4000);
    }
    expect(getHexFillColorExpression("rent").slice(1, 3)).toEqual([
      ["==", ["get", "medianRentGbp"], 0], NO_RENT_COLOR,
    ]);
  });

  it("treats maxRentGbp >= 4000 as uncapped so >\u00a34,000/mo hexes stay included", () => {
    const baseCell = isochrone.cells[0]!;
    const luxuryCell = {
      ...baseCell,
      scheduledMins: 25,
      p50Mins: 28,
      p90Mins: 32,
      satLateMins: 35,
      medianRentGbp: 4850,
    };

    const uncappedGeoJson = buildHexGeoJson([luxuryCell], {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: 4000,
    });
    expect(uncappedGeoJson.features[0]?.properties.withinBudget).toBe(true);

    const uncappedSummary = computeReachabilitySummary(
      [luxuryCell],
      "p90",
      60,
      4000,
    );
    expect(uncappedSummary.affordableHexes).toBe(1);
    expect(uncappedSummary.reachableHexes).toBe(1);

    const cappedGeoJson = buildHexGeoJson([luxuryCell], {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: 3900,
    });
    expect(cappedGeoJson.features[0]?.properties.withinBudget).toBe(false);

    const cappedSummary = computeReachabilitySummary(
      [luxuryCell],
      "p90",
      60,
      3900,
    );
    expect(cappedSummary.affordableHexes).toBe(0);
    expect(cappedSummary.reachableHexes).toBe(0);
  });
});
