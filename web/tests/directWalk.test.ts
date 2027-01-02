import { cellToLatLng } from "h3-js";
import { describe, expect, it } from "vitest";
import { buildRouteOverlayGeoJson } from "../src/map/mapController";
import { LondonDemoEngine, combineMaxMinutes } from "../src/worker/demoEngine";
import {
  DIRECT_WALK_ALTERNATIVE_MINS,
  DIRECT_WALK_CAP_MINS,
  WALK_DETOUR_FACTOR,
  WALK_SPEED_KMH,
  capWithDirectWalk,
  directWalkCapMins,
  estimateDirectWalkMins,
  formatDirectWalkDriver,
  getDirectWalkAlternative,
  isDirectWalkBetterOrEqual,
} from "../src/worker/directWalk";
import {
  getOfficeHub,
  hubToPinInput,
  type HexExplanation,
} from "../src/worker/types";

describe("directWalk", () => {
  it("exports walk speed and threshold constants matching the ETL model", () => {
    expect(DIRECT_WALK_CAP_MINS).toBe(30);
    expect(DIRECT_WALK_ALTERNATIVE_MINS).toBe(35);
    expect(WALK_SPEED_KMH).toBe(4.8);
    expect(WALK_DETOUR_FACTOR).toBe(1.3);
  });

  it("estimates door-to-door walking time from Farringdon to King's Cross within the 30-minute cap", () => {
    const farringdonToKingsCross = estimateDirectWalkMins(
      51.5203,
      -0.1053,
      51.5308,
      -0.1238,
    );
    expect(farringdonToKingsCross).toBe(29);
    expect(farringdonToKingsCross).toBeLessThanOrEqual(DIRECT_WALK_CAP_MINS);

    // Distance estimation is symmetric.
    expect(
      estimateDirectWalkMins(51.5308, -0.1238, 51.5203, -0.1053),
    ).toBe(farringdonToKingsCross);

    // Identical coordinates take 0 minutes; any positive distance rounds up to at least 1.
    expect(estimateDirectWalkMins(51.5308, -0.1238, 51.5308, -0.1238)).toBe(0);
    expect(estimateDirectWalkMins(51.5308, -0.1238, 51.53081, -0.1238)).toBe(1);
  });

  it("routes cross-Thames direct walks via pedestrian bridges and foot tunnels", () => {
    const cw = getOfficeHub("canary_wharf");
    for (const southHex of [
      "89194ad22cfffff", // SE16 Rotherhithe
      "89194ad2053ffff", // SE10 Greenwich Peninsula
      "89194ad201bffff", // North Greenwich
    ]) {
      const [lat, lng] = cellToLatLng(southHex);
      expect(estimateDirectWalkMins(lat, lng, cw.lat, cw.lng)).toBeGreaterThan(
        60,
      );
    }

    // Rotherhithe <-> Wapping must detour via Tower Bridge rather than cross the river.
    const [rothLat, rothLng] = cellToLatLng("89194ad22cfffff");
    expect(
      estimateDirectWalkMins(rothLat, rothLng, 51.5043, -0.0558),
    ).toBeGreaterThan(60);

    // Waterloo <-> Embankment uses Golden Jubilee Bridges (~13 min).
    const waterlooEmbankment = estimateDirectWalkMins(
      51.5031,
      -0.1132,
      51.5074,
      -0.1223,
    );
    expect(waterlooEmbankment).toBeGreaterThanOrEqual(10);
    expect(waterlooEmbankment).toBeLessThanOrEqual(16);

    // Island Gardens <-> Cutty Sark uses Greenwich Foot Tunnel (~14 min).
    const islandCutty = estimateDirectWalkMins(
      51.4879,
      -0.0103,
      51.482,
      -0.0095,
    );
    expect(islandCutty).toBeGreaterThanOrEqual(11);
    expect(islandCutty).toBeLessThanOrEqual(17);
  });

  it("applies capWithDirectWalk at the 30 / 31 minute boundary", () => {
    expect(capWithDirectWalk(42, 30)).toBe(30);
    expect(capWithDirectWalk(24, 30)).toBe(24);
    expect(capWithDirectWalk(null, 30)).toBe(30);

    expect(capWithDirectWalk(42, 31)).toBe(42);
    expect(capWithDirectWalk(null, 31)).toBeNull();
    expect(capWithDirectWalk(42, undefined)).toBe(42);
    expect(capWithDirectWalk(null, undefined)).toBeNull();
  });

  it("surfaces walk-only alternatives up to 35 minutes and decides walk-only takeover at <= 30 minutes", () => {
    expect(getDirectWalkAlternative(30)).toBe(30);
    expect(getDirectWalkAlternative(35)).toBe(35);
    expect(getDirectWalkAlternative(36)).toBeUndefined();

    expect(isDirectWalkBetterOrEqual(30, 30)).toBe(true);
    expect(isDirectWalkBetterOrEqual(35, 29)).toBe(true);
    expect(isDirectWalkBetterOrEqual(null, 28)).toBe(true);
    expect(isDirectWalkBetterOrEqual(20, 29)).toBe(false);
    expect(isDirectWalkBetterOrEqual(45, 31)).toBe(false);
    expect(isDirectWalkBetterOrEqual(null, 31)).toBe(false);

    expect(formatDirectWalkDriver("King's Cross", 24, false)).toBe(
      "Walking distance directly to King's Cross (about 24 min). No rail reliability penalty applies.",
    );
    expect(formatDirectWalkDriver("King's Cross", 24, true)).toBe(
      "Walking distance directly from King's Cross (about 24 min). No rail reliability penalty applies.",
    );
  });

  it("lets a longer walking limit raise the direct-walk cap but never lower it", () => {
    expect(directWalkCapMins(5)).toBe(30);
    expect(directWalkCapMins(30)).toBe(30);
    expect(directWalkCapMins(45)).toBe(45);

    expect(capWithDirectWalk(60, 45, 45)).toBe(45);
    expect(capWithDirectWalk(60, 46, 45)).toBe(60);
    expect(isDirectWalkBetterOrEqual(null, 45, 45)).toBe(true);
    expect(isDirectWalkBetterOrEqual(null, 46, 45)).toBe(false);
    expect(getDirectWalkAlternative(35, 30)).toBe(35);
    expect(getDirectWalkAlternative(45, 45)).toBe(45);
    expect(getDirectWalkAlternative(46, 45)).toBeUndefined();
  });

  it("caps each partner pin before combining with max in couple mode", () => {
    // Pin A has slow transit (45 min) but a 20-min direct walk -> capped to 20.
    // Pin B has 32-min transit and is far (90-min walk) -> uncapped 32.
    // Couple total must be max(20, 32) = 32, not max(45, 32) = 45.
    const pinACapped = capWithDirectWalk(45, 20);
    const pinBCapped = capWithDirectWalk(32, 90);
    expect(combineMaxMinutes(pinACapped, pinBCapped)).toBe(32);

    // Pin A unreachable by transit (null) is rescued by a 18-min walk before combining.
    expect(
      combineMaxMinutes(capWithDirectWalk(null, 18), capWithDirectWalk(25, 80)),
    ).toBe(25);

    // Pin A unreachable and > 30 min walk stays unreachable after combining.
    expect(
      combineMaxMinutes(capWithDirectWalk(null, 31), capWithDirectWalk(25, 80)),
    ).toBeNull();
  });

  it("draws a dashed direct-walk line on the map overlay when a route is walk-only", () => {
    const explanation: HexExplanation = {
      h3Index: "89194ad329bffff",
      bestStationName: "King's Cross",
      walkMins: 24,
      directWalkMins: 24,
      scheduledMins: 24,
      p50Mins: 24,
      p90Mins: 24,
      medianRentGbp: 2700,
      medianPriceKGbp: 750,
      homeCoords: [-0.1053, 51.5203],
      officeCoords: [-0.1238, 51.5308],
      legs: [],
      degradationDriver: formatDirectWalkDriver("King's Cross", 24, false),
      reliabilityNotice: "Notice",
    };

    const overlay = buildRouteOverlayGeoJson(explanation);
    expect(overlay.stops.features).toHaveLength(0);
    expect(overlay.lines.features).toHaveLength(1);
    expect(overlay.lines.features[0]).toMatchObject({
      properties: { kind: "walk", mode: "walk", pin: "A", routeName: "Walk" },
      geometry: {
        type: "LineString",
        coordinates: [explanation.homeCoords, explanation.officeCoords],
      },
    });

    // End-to-end check with LondonDemoEngine walk-only explanation (Old Street -> Liverpool Street P90).
    const engine = new LondonDemoEngine();
    const oldStreetHex = engine.getStationHex("old_street")!;
    const liverpoolStreetPin = hubToPinInput(getOfficeHub("liverpool_street"));
    const demoWalkExp = engine.explainHex(
      oldStreetHex,
      "p90",
      "morning",
      liverpoolStreetPin,
      null,
    );
    expect(demoWalkExp.legs).toEqual([]);
    const demoOverlay = buildRouteOverlayGeoJson(demoWalkExp);
    expect(demoOverlay.stops.features).toHaveLength(0);
    expect(demoOverlay.lines.features).toHaveLength(1);
    expect(demoOverlay.lines.features[0]).toMatchObject({
      properties: { kind: "walk", mode: "walk", pin: "A", routeName: "Walk" },
      geometry: {
        type: "LineString",
        coordinates: [demoWalkExp.homeCoords, demoWalkExp.officeCoords],
      },
    });
  });
});
