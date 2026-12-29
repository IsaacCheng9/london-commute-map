import { describe, expect, it } from "vitest";
import { buildRouteOverlayGeoJson } from "../src/map/mapController";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import {
  getOfficeHub,
  hubToPinInput,
  type HexExplanation,
} from "../src/worker/types";

function makeBaseExplanation(
  overrides: Partial<HexExplanation> = {},
): HexExplanation {
  return {
    h3Index: "89195da4d8fffff",
    bestStationName: "Hatfield",
    walkMins: 6,
    scheduledMins: 35,
    p50Mins: 39,
    p90Mins: 52,
    satLateMins: 68,
    medianRentGbp: 1320,
    medianPriceKGbp: 365,
    homeCoords: [-0.222, 51.766],
    officeCoords: [-0.021, 51.504],
    legs: [
      {
        routeName: "Great Northern",
        mode: "national_rail",
        fromStop: "Hatfield",
        toStop: "King's Cross St Pancras",
        fromCoords: [-0.2165, 51.764],
        toCoords: [-0.1238, 51.5308],
        durationMins: 24,
        cancelRatePct: 8.2,
        p90DelayMins: 18,
      },
      {
        routeName: "Transfer",
        fromStop: "King's Cross St Pancras",
        toStop: "King's Cross St Pancras",
        fromCoords: [-0.1238, 51.5308],
        toCoords: [-0.1238, 51.5308],
        durationMins: 4,
        cancelRatePct: 0,
        p90DelayMins: 0,
      },
      {
        routeName: "Jubilee line",
        mode: "tube",
        fromStop: "King's Cross St Pancras",
        toStop: "Canary Wharf",
        fromCoords: [-0.1238, 51.5308],
        toCoords: [-0.0195, 51.5035],
        durationMins: 18,
        cancelRatePct: 1.6,
        p90DelayMins: 5,
      },
    ],
    degradationDriver: "Great Northern delays",
    reliabilityNotice: "Notice",
    ...overrides,
  };
}

describe("buildRouteOverlayGeoJson", () => {
  it("returns empty FeatureCollections for null explanation", () => {
    const overlay = buildRouteOverlayGeoJson(null);
    expect(overlay).toEqual({
      lines: { type: "FeatureCollection", features: [] },
      stops: { type: "FeatureCollection", features: [] },
    });
  });

  it("builds morning walk, transit, and deduplicated stop features", () => {
    const explanation = makeBaseExplanation();
    const overlay = buildRouteOverlayGeoJson(explanation);

    expect(overlay.lines.features).toHaveLength(4);
    expect(overlay.lines.features[0]).toMatchObject({
      properties: { kind: "walk", mode: "walk", pin: "A", routeName: "Walk" },
      geometry: {
        type: "LineString",
        coordinates: [explanation.homeCoords, [-0.2165, 51.764]],
      },
    });
    expect(overlay.lines.features[1]).toMatchObject({
      properties: {
        kind: "transit",
        mode: "national_rail",
        pin: "A",
        routeName: "Great Northern",
      },
      geometry: {
        type: "LineString",
        coordinates: [
          [-0.2165, 51.764],
          [-0.1238, 51.5308],
        ],
      },
    });
    expect(overlay.lines.features[2]).toMatchObject({
      properties: {
        kind: "transit",
        mode: "tube",
        pin: "A",
        routeName: "Jubilee line",
      },
      geometry: {
        type: "LineString",
        coordinates: [
          [-0.1238, 51.5308],
          [-0.0195, 51.5035],
        ],
      },
    });
    expect(overlay.lines.features[3]).toMatchObject({
      properties: { kind: "walk", mode: "walk", pin: "A", routeName: "Walk" },
      geometry: {
        type: "LineString",
        coordinates: [[-0.0195, 51.5035], explanation.officeCoords],
      },
    });

    expect(overlay.stops.features.map((s) => s.properties)).toEqual([
      { name: "Hatfield", pin: "A", role: "terminal" },
      { name: "King's Cross St Pancras", pin: "A", role: "interchange" },
      { name: "Canary Wharf", pin: "A", role: "terminal" },
    ]);
  });

  it("attaches walk legs to the right ends for evening and Saturday homebound journeys", () => {
    const homeCoords: readonly [number, number] = [-0.222, 51.766];
    const officeCoords: readonly [number, number] = [-0.021, 51.504];
    const homebound = makeBaseExplanation({
      homeCoords,
      officeCoords,
      legs: [
        {
          routeName: "Jubilee line",
          mode: "tube",
          fromStop: "Canary Wharf",
          toStop: "King's Cross St Pancras",
          fromCoords: [-0.0195, 51.5035],
          toCoords: [-0.1238, 51.5308],
          durationMins: 18,
          cancelRatePct: 1.6,
          p90DelayMins: 5,
        },
        {
          routeName: "Great Northern",
          mode: "national_rail",
          fromStop: "King's Cross St Pancras",
          toStop: "Hatfield",
          fromCoords: [-0.1238, 51.5308],
          toCoords: [-0.2165, 51.764],
          durationMins: 24,
          cancelRatePct: 8.2,
          p90DelayMins: 18,
        },
      ],
    });

    const overlay = buildRouteOverlayGeoJson(homebound);
    const walks = overlay.lines.features.filter(
      (f) => f.properties.kind === "walk",
    );
    expect(walks).toHaveLength(2);
    expect(walks[0]?.geometry.coordinates).toEqual([
      officeCoords,
      [-0.0195, 51.5035],
    ]);
    expect(walks[1]?.geometry.coordinates).toEqual([
      [-0.2165, 51.764],
      homeCoords,
    ]);

    // Verify end-to-end against DemoEngine Saturday homebound output.
    const engine = new LondonDemoEngine();
    const hatfieldHex = engine.getStationHex("hatfield")!;
    const satExp = engine.explainHex(
      hatfieldHex,
      "sat_late",
      "morning",
      hubToPinInput(getOfficeHub("canary_wharf")),
      null,
    );
    const satOverlay = buildRouteOverlayGeoJson(satExp);
    const satWalks = satOverlay.lines.features.filter(
      (f) => f.properties.kind === "walk",
    );
    expect(satWalks.length).toBeGreaterThanOrEqual(1);
    const lastWalk = satWalks.at(-1)!;
    expect(lastWalk.geometry.coordinates[0]).toEqual(
      satExp.legs.at(-1)?.toCoords,
    );
    expect(lastWalk.geometry.coordinates[1]).toEqual(satExp.homeCoords);
  });

  it("renders both Pin A and Pin B routes in couple mode and keeps transfer walks", () => {
    const couple = makeBaseExplanation({
      pinAStationName: "Hatfield",
      pinAWalkMins: 6,
      pinBStationName: "Hatfield",
      pinBWalkMins: 6,
      pinBOfficeCoords: [-0.1415, 51.5152],
      pinBLegs: [
        {
          routeName: "Great Northern",
          mode: "national_rail",
          fromStop: "Hatfield",
          toStop: "Finsbury Park",
          fromCoords: [-0.2165, 51.764],
          toCoords: [-0.1065, 51.5642],
          durationMins: 18,
          cancelRatePct: 8.2,
          p90DelayMins: 18,
        },
        {
          routeName: "Transfer",
          fromStop: "Finsbury Park",
          toStop: "Finsbury Park (Victoria)",
          fromCoords: [-0.1065, 51.5642],
          toCoords: [-0.106, 51.5646],
          durationMins: 3,
          cancelRatePct: 0,
          p90DelayMins: 0,
        },
        {
          routeName: "Victoria line",
          mode: "tube",
          fromStop: "Finsbury Park (Victoria)",
          toStop: "Oxford Circus",
          fromCoords: [-0.106, 51.5646],
          toCoords: [-0.141, 51.5155],
          durationMins: 11,
          cancelRatePct: 1.1,
          p90DelayMins: 4,
        },
      ],
    });

    const overlay = buildRouteOverlayGeoJson(couple);
    const pinALines = overlay.lines.features.filter(
      (f) => f.properties.pin === "A",
    );
    const pinBLines = overlay.lines.features.filter(
      (f) => f.properties.pin === "B",
    );
    expect(pinALines.some((f) => f.properties.kind === "transit")).toBe(true);
    expect(pinBLines.some((f) => f.properties.kind === "transit")).toBe(true);
    expect(pinBLines.some((f) => f.properties.kind === "transfer")).toBe(true);
    expect(
      pinBLines.some(
        (f) =>
          f.properties.kind === "walk" &&
          f.geometry.coordinates[1][0] === -0.1415,
      ),
    ).toBe(true);

    // Hatfield is shared by Pin A and Pin B and must not be duplicated.
    const hatfieldStops = overlay.stops.features.filter(
      (s) => s.properties.name === "Hatfield",
    );
    expect(hatfieldStops).toHaveLength(1);
    expect(
      overlay.stops.features.some(
        (s) => s.properties.name === "Oxford Circus" && s.properties.pin === "B",
      ),
    ).toBe(true);
  });

  it("skips missing or invalid coordinates gracefully without emitting NaN", () => {
    const broken = makeBaseExplanation({
      homeCoords: [Number.NaN, 51.5],
      officeCoords: undefined,
      legs: [
        {
          routeName: "Broken Leg",
          mode: "tube",
          fromStop: "Unknown A",
          toStop: "Unknown B",
          fromCoords: undefined,
          toCoords: [-0.1238, 51.5308],
          durationMins: 10,
          cancelRatePct: 1,
          p90DelayMins: 2,
        },
        {
          routeName: "Out of Range Leg",
          mode: "dlr",
          fromStop: "Bad",
          toStop: "Good",
          fromCoords: [999, 51.5],
          toCoords: [-0.0195, 51.5035],
          durationMins: 5,
          cancelRatePct: 1,
          p90DelayMins: 2,
        },
        {
          routeName: "Elizabeth line",
          mode: "elizabeth",
          fromStop: "Farringdon",
          toStop: "Canary Wharf",
          fromCoords: [-0.1053, 51.5203],
          toCoords: [-0.0195, 51.5035],
          durationMins: 9,
          cancelRatePct: 2.9,
          p90DelayMins: 8,
        },
      ],
    });

    const overlay = buildRouteOverlayGeoJson(broken);
    expect(overlay.lines.features).toHaveLength(1);
    expect(overlay.lines.features[0]?.properties).toEqual({
      kind: "transit",
      mode: "elizabeth",
      pin: "A",
      routeName: "Elizabeth line",
    });
    expect(overlay.stops.features).toHaveLength(2);

    const serialized = JSON.stringify(overlay);
    expect(serialized).not.toContain("NaN");
    expect(serialized).not.toContain("null");
  });

  it("handles direct walking cells vs unreachable cells cleanly", () => {
    const directWalk = makeBaseExplanation({
      bestStationName: "Bank",
      walkMins: 4,
      homeCoords: [-0.09, 51.514],
      officeCoords: [-0.0886, 51.5133],
      legs: [],
    });
    const walkOverlay = buildRouteOverlayGeoJson(directWalk);
    expect(walkOverlay.lines.features).toHaveLength(1);
    expect(walkOverlay.lines.features[0]?.properties.kind).toBe("walk");
    expect(walkOverlay.stops.features).toHaveLength(0);

    const unreachable = makeBaseExplanation({
      bestStationName: undefined,
      walkMins: undefined,
      scheduledMins: null,
      p50Mins: null,
      p90Mins: null,
      satLateMins: null,
      legs: [],
    });
    const emptyOverlay = buildRouteOverlayGeoJson(unreachable);
    expect(emptyOverlay.lines.features).toHaveLength(0);
    expect(emptyOverlay.stops.features).toHaveLength(0);
  });

  it("prefers exact homeStationName match over inverted geometry so walk legs stay uncrossed", () => {
    // Footpath barriers or approximate hex centroids can place homeCoords
    // closer to lastCoords and officeCoords closer to firstCoords as the crow
    // flies, inverting the squared-distance heuristic.
    const homeCoords: readonly [number, number] = [-0.015, 51.502];
    const officeCoords: readonly [number, number] = [-0.006, 51.501];
    const firstCoords: readonly [number, number] = [-0.003, 51.5];
    const lastCoords: readonly [number, number] = [-0.0195, 51.5035];

    const inverted = makeBaseExplanation({
      bestStationName: "North Greenwich",
      pinAStationName: "North Greenwich",
      homeCoords,
      officeCoords,
      legs: [
        {
          routeName: "Jubilee line",
          mode: "tube",
          fromStop: "North Greenwich",
          toStop: "Canary Wharf",
          fromCoords: firstCoords,
          toCoords: lastCoords,
          durationMins: 3,
          cancelRatePct: 1.6,
          p90DelayMins: 4,
        },
      ],
    });

    const overlay = buildRouteOverlayGeoJson(inverted);
    const walks = overlay.lines.features.filter(
      (f) => f.properties.kind === "walk",
    );
    expect(walks).toHaveLength(2);
    expect(walks[0]?.geometry.coordinates).toEqual([homeCoords, firstCoords]);
    expect(walks[1]?.geometry.coordinates).toEqual([lastCoords, officeCoords]);
  });

  it("emits bus transit lines and preserves (Bus) stop names on overlays", () => {
    const busJourney = makeBaseExplanation({
      bestStationName: "Dalston Junction (Bus)",
      pinAStationName: "Dalston Junction (Bus)",
      homeCoords: [-0.076, 51.546],
      officeCoords: [-0.1238, 51.5308],
      legs: [
        {
          routeName: "Bus 38",
          mode: "bus",
          fromStop: "Dalston Junction (Bus)",
          toStop: "Angel (Bus)",
          fromCoords: [-0.0755, 51.5462],
          toCoords: [-0.1058, 51.5322],
          durationMins: 14,
          cancelRatePct: 2,
          p90DelayMins: 6,
        },
      ],
    });

    const overlay = buildRouteOverlayGeoJson(busJourney);
    const transit = overlay.lines.features.find(
      (f) => f.properties.kind === "transit",
    );
    expect(transit?.properties).toEqual({
      kind: "transit",
      mode: "bus",
      pin: "A",
      routeName: "Bus 38",
    });
    expect(
      overlay.stops.features.map((f) => f.properties.name),
    ).toContain("Dalston Junction (Bus)");
  });

  it("distinguishes rail and (Bus) stops with the same base name when attaching walk anchors", () => {
    // Place home and office symmetrically across the perpendicular bisector of
    // firstCoords and lastCoords so squared-distance cannot disambiguate direction.
    const firstCoords: readonly [number, number] = [-0.075, 51.546];
    const lastCoords: readonly [number, number] = [-0.075, 51.548];
    const homeCoords: readonly [number, number] = [-0.076, 51.547];
    const officeCoords: readonly [number, number] = [-0.074, 51.547];

    // Homebound to bus stop: fromStop is rail, toStop is (Bus), home is (Bus).
    const toBusHome = makeBaseExplanation({
      bestStationName: "Dalston Junction (Bus)",
      pinAStationName: "Dalston Junction (Bus)",
      homeCoords,
      officeCoords,
      legs: [
        {
          routeName: "Bus 38",
          mode: "bus",
          fromStop: "Dalston Junction",
          toStop: "Dalston Junction (Bus)",
          fromCoords: firstCoords,
          toCoords: lastCoords,
          durationMins: 4,
          cancelRatePct: 2,
          p90DelayMins: 5,
        },
      ],
    });

    const toBusOverlay = buildRouteOverlayGeoJson(toBusHome);
    const toBusWalks = toBusOverlay.lines.features.filter(
      (f) => f.properties.kind === "walk",
    );
    expect(toBusWalks).toHaveLength(2);
    expect(toBusWalks[0]?.geometry.coordinates).toEqual([
      officeCoords,
      firstCoords,
    ]);
    expect(toBusWalks[1]?.geometry.coordinates).toEqual([
      lastCoords,
      homeCoords,
    ]);

    // Homebound to rail stop: fromStop is (Bus), toStop is rail, home is rail.
    const toRailHome = makeBaseExplanation({
      bestStationName: "Dalston Junction",
      pinAStationName: "Dalston Junction",
      homeCoords,
      officeCoords,
      legs: [
        {
          routeName: "Bus 38",
          mode: "bus",
          fromStop: "Dalston Junction (Bus)",
          toStop: "Dalston Junction",
          fromCoords: firstCoords,
          toCoords: lastCoords,
          durationMins: 4,
          cancelRatePct: 2,
          p90DelayMins: 5,
        },
      ],
    });

    const toRailOverlay = buildRouteOverlayGeoJson(toRailHome);
    const toRailWalks = toRailOverlay.lines.features.filter(
      (f) => f.properties.kind === "walk",
    );
    expect(toRailWalks).toHaveLength(2);
    expect(toRailWalks[0]?.geometry.coordinates).toEqual([
      officeCoords,
      firstCoords,
    ]);
    expect(toRailWalks[1]?.geometry.coordinates).toEqual([
      lastCoords,
      homeCoords,
    ]);
  });
});
