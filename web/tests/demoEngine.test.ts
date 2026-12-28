import { describe, expect, it } from "vitest";
import {
  LondonDemoEngine,
  combineMaxMinutes,
} from "../src/worker/demoEngine";
import { OFFICE_HUBS, hubToPinInput } from "../src/worker/types";

describe("LondonDemoEngine", () => {
  const engine = new LondonDemoEngine();
  const kingsCross = OFFICE_HUBS.find((h) => h.id === "kings_cross")!;
  const canaryWharf = OFFICE_HUBS.find((h) => h.id === "canary_wharf")!;

  it("maintains Scheduled <= P50 <= P90 monotonicity across all 7 office hubs", () => {
    expect(engine.getHexCount()).toBeGreaterThan(500);

    for (const hub of OFFICE_HUBS) {
      const response = engine.computeIsochrone({
        requestId: 1,
        mode: "p90",
        pinA: hubToPinInput(hub),
        pinB: null,
        maxCutoffMins: 60,
      });

      expect(response.engineSource).toBe("demo");
      expect(response.cells.length).toBe(engine.getHexCount());

      for (const cell of response.cells) {
        if (cell.scheduledMins !== null && cell.p50Mins !== null) {
          expect(cell.scheduledMins).toBeLessThanOrEqual(cell.p50Mins);
        }
        if (cell.p50Mins !== null && cell.p90Mins !== null) {
          expect(cell.p50Mins).toBeLessThanOrEqual(cell.p90Mins);
        }
      }
    }
  });

  it("models substantial Great Northern P90 and Sat 23:30 degradation from Hatfield to King's Cross", () => {
    const hatfieldHex = engine.getStationHex("hatfield");
    expect(hatfieldHex).not.toBeNull();

    const explanation = engine.explainHex(
      hatfieldHex!,
      "p90",
      hubToPinInput(kingsCross),
      null,
    );

    expect(explanation.bestStationName).toBe("Hatfield");
    expect(explanation.scheduledMins).not.toBeNull();
    expect(explanation.p50Mins).not.toBeNull();
    expect(explanation.p90Mins).not.toBeNull();
    expect(explanation.satLateMins).not.toBeNull();

    const p90Delta = explanation.p90Mins! - explanation.scheduledMins!;
    const satDelta = explanation.satLateMins! - explanation.scheduledMins!;

    expect(p90Delta).toBeGreaterThanOrEqual(15);
    expect(satDelta).toBeGreaterThanOrEqual(25);
    expect(explanation.degradationDriver).toContain("Great Northern");
    expect(explanation.degradationDriver).toContain("8.2%");
    expect(explanation.reliabilitySource).toBe("hsp");
    expect(explanation.legs.some((leg) => leg.routeName === "Great Northern")).toBe(
      true,
    );
  });

  it("keeps Night Tube corridors resilient at Saturday 23:30 compared to outer National Rail", () => {
    const walthamstowHex = engine.getStationHex("walthamstow_central")!;
    const hatfieldHex = engine.getStationHex("hatfield")!;

    const walthamstow = engine.explainHex(
      walthamstowHex,
      "sat_late",
      hubToPinInput(kingsCross),
      null,
    );
    const hatfield = engine.explainHex(
      hatfieldHex,
      "sat_late",
      hubToPinInput(kingsCross),
      null,
    );

    const walthamstowSatDelta =
      walthamstow.satLateMins! - walthamstow.scheduledMins!;
    const hatfieldSatDelta = hatfield.satLateMins! - hatfield.scheduledMins!;

    expect(walthamstowSatDelta).toBeLessThan(12);
    expect(hatfieldSatDelta).toBeGreaterThan(walthamstowSatDelta * 2);
    expect(walthamstow.degradationDriver).toContain("Night Tube");
    expect(walthamstow.reliabilitySource).toBe("tfl_ejt");
  });

  it("computes dual-pin couple overlap as max(Pin A, Pin B) and propagates unreachable cells", () => {
    const singleA = engine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      pinA: hubToPinInput(kingsCross),
      pinB: null,
      maxCutoffMins: 60,
    });
    const singleB = engine.computeIsochrone({
      requestId: 2,
      mode: "p90",
      pinA: hubToPinInput(canaryWharf),
      pinB: null,
      maxCutoffMins: 60,
    });
    const couple = engine.computeIsochrone({
      requestId: 3,
      mode: "p90",
      pinA: hubToPinInput(kingsCross),
      pinB: hubToPinInput(canaryWharf),
      maxCutoffMins: 60,
    });

    const mapA = new Map(singleA.cells.map((c) => [c.h3Index, c]));
    const mapB = new Map(singleB.cells.map((c) => [c.h3Index, c]));

    for (const cell of couple.cells) {
      const a = mapA.get(cell.h3Index)!;
      const b = mapB.get(cell.h3Index)!;

      const expectedP90 =
        a.p90Mins === null || b.p90Mins === null
          ? null
          : Math.max(a.p90Mins, b.p90Mins);
      const expectedSched =
        a.scheduledMins === null || b.scheduledMins === null
          ? null
          : Math.max(a.scheduledMins, b.scheduledMins);

      expect(cell.p90Mins).toBe(expectedP90);
      expect(cell.scheduledMins).toBe(expectedSched);
      expect(cell.pinAMins).toBe(a.p90Mins);
      expect(cell.pinBMins).toBe(b.p90Mins);
    }

    const stratfordHex = engine.getStationHex("stratford")!;
    const explanation = engine.explainHex(
      stratfordHex,
      "p90",
      hubToPinInput(kingsCross),
      hubToPinInput(canaryWharf),
    );
    expect(explanation.pinBLegs).toBeDefined();
    expect(explanation.degradationDriver).toContain("Couple overlap");
  });

  it("propagates unreachable (null) in couple overlap combination", () => {
    expect(combineMaxMinutes(32, 48)).toBe(48);
    expect(combineMaxMinutes(55, 29)).toBe(55);
    expect(combineMaxMinutes(null, 40)).toBeNull();
    expect(combineMaxMinutes(40, null)).toBeNull();
    expect(combineMaxMinutes(null, null)).toBeNull();
  });

  it("snaps arbitrary dropped map pins to the nearest transit station", () => {
    const resolved = engine.resolvePin({
      lng: -0.0155,
      lat: 51.4785,
      label: "Custom Pin near Greenwich",
    });

    expect(resolved.snappedStationId).toBe("greenwich");
    expect(resolved.snappedStationName).toBe("Greenwich");
    expect(resolved.snapWalkMins).toBeGreaterThanOrEqual(1);
    expect(resolved.snapWalkMins).toBeLessThanOrEqual(5);
  });
});
