// @vitest-environment jsdom
import { cellToLatLng } from "h3-js";
import { describe, expect, it } from "vitest";
import { createInitialAppState } from "../src/state/appState";
import { TestCard as HexInspectorCard } from "./areaCard";
import {
  LondonDemoEngine,
  combineMaxMinutes,
} from "../src/worker/demoEngine";
import {
  DIRECT_WALK_ALTERNATIVE_MINS,
  DIRECT_WALK_CAP_MINS,
  estimateDirectWalkMins,
} from "../src/worker/directWalk";
import {
  OFFICE_HUBS,
  getOfficeHub,
  RELIABILITY_MODES,
  getModeMinutes,
  hubToPinInput,
  type MaxChanges,
  type PinInput,
  type ReliabilityMode,
  type RouteLeg,
  type WeekdayTrip,
} from "../src/worker/types";

describe("LondonDemoEngine", () => {
  const engine = new LondonDemoEngine();
  const kingsCross = OFFICE_HUBS.find((h) => h.id === "kings_cross")!;
  const canaryWharf = OFFICE_HUBS.find((h) => h.id === "canary_wharf")!;

  it("reverses the weekday route in the evening without changing the times", () => {
    const hatfield = engine.getStationHex("hatfield")!;
    const pin = hubToPinInput(getOfficeHub("mayfair"));
    const explain = (trip: WeekdayTrip) =>
      engine.explainHex(hatfield, "p90", trip, pin, null);
    const morning = explain("morning");
    const evening = explain("evening");
    const stops = (legs: readonly RouteLeg[]) =>
      legs.map((leg) => [leg.fromStop, leg.toStop]);
    expect(morning.legs.length).toBeGreaterThan(1);
    expect(stops(evening.legs)).toEqual(
      stops(morning.legs)
        .reverse()
        .map(([from, to]) => [to, from]),
    );
    expect(evening.p90Mins).toBe(morning.p90Mins);
    expect(evening.degradationDriver).toContain("journey from Mayfair");
    expect(morning.degradationDriver).toContain("journey to Mayfair");
  });

  it("lists the preset offices in order and opens on King's Cross and Canary Wharf", () => {
    // Real routing fails if a station name differs from TfL's timetable.
    expect(
      OFFICE_HUBS.map((hub) => [hub.id, hub.name, hub.timetableStation]),
    ).toEqual([
      ["bank_monument", "Bank", "Bank"],
      ["liverpool_street", "Liverpool Street", "Liverpool Street"],
      ["soho", "Soho", "Tottenham Court Road"],
      ["mayfair", "Mayfair", "Oxford Circus"],
      ["canary_wharf", "Canary Wharf", "Canary Wharf"],
      ["kings_cross", "King's Cross", "King's Cross St. Pancras"],
      ["victoria", "Victoria", "Victoria"],
    ]);
    const state = createInitialAppState();
    expect(state.pinA.label).toBe("King's Cross");
    expect(state.pinB.label).toBe("Canary Wharf");
  });

  it.each([
    ["soho", "Soho", "Tottenham Court Road"],
    ["mayfair", "Mayfair", "Oxford Circus"],
  ])("routes %s to its own station, which is also the nearest", (id, label, station) => {
    const { hubId, ...droppedPin } = hubToPinInput(getOfficeHub(id));
    expect(engine.resolvePin({ ...droppedPin, hubId })).toMatchObject({
      label,
      snappedStationName: station,
    });
    // A pin dropped on the same spot must not disagree with the preset.
    expect(engine.resolvePin(droppedPin).snappedStationName).toBe(station);
  });

  it.each([
    ["ealing_broadway", "Elizabeth line"],
    ["stratford", "Elizabeth line"],
    ["shepherds_bush", "Central line"],
    ["camden_town", "Northern line"],
    ["waterloo", "Northern line"],
  ])("reaches Soho from %s on one train", (stationId, line) => {
    const { legs } = engine.explainHex(
      engine.getStationHex(stationId)!,
      "scheduled",
      "morning",
      hubToPinInput(getOfficeHub("soho")),
      null,
    );
    expect(legs.map((leg) => [leg.routeName, leg.toStop])).toEqual([
      [expect.stringContaining(line), "Tottenham Court Road"],
    ]);
  });

  // Expect the times from before Tottenham Court Road split each link, which
  // include a 3 minute wait.
  it.each([
    ["camden_town", "Waterloo", -0.1143, 51.5036, 15],
    ["bond_street", "Farringdon", -0.1053, 51.5203, 8],
    ["oxford_circus", "Bank / Monument", -0.0886, 51.5133, 12],
  ])("keeps the through time from %s to %s", (stationId, station, lng, lat, mins) => {
    const { legs } = engine.explainHex(
      engine.getStationHex(stationId)!,
      "scheduled",
      "morning",
      { lng, lat, label: station },
      null,
    );
    expect(legs.map((leg) => [leg.toStop, leg.durationMins])).toEqual([
      [station, mins],
    ]);
  });

  it("maintains Scheduled <= P50 <= P90 monotonicity across all office hubs", () => {
    expect(engine.getHexCount()).toBeGreaterThan(500);

    for (const hub of OFFICE_HUBS) {
      const response = engine.computeIsochrone({
        requestId: 1,
        mode: "p90",
        trip: "morning",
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

  it("models substantial Great Northern P90 degradation from Hatfield to King's Cross", () => {
    const hatfieldHex = engine.getStationHex("hatfield");
    expect(hatfieldHex).not.toBeNull();

    const explanation = engine.explainHex(
      hatfieldHex!,
      "p90",
      "morning",
      hubToPinInput(kingsCross),
      null,
    );

    expect(explanation.bestStationName).toBe("Hatfield");
    expect(explanation.scheduledMins).not.toBeNull();
    expect(explanation.p50Mins).not.toBeNull();
    expect(explanation.p90Mins).not.toBeNull();

    const p90Delta = explanation.p90Mins! - explanation.scheduledMins!;

    expect(p90Delta).toBeGreaterThanOrEqual(15);
    expect(explanation.degradationDriver).toContain("Great Northern");
    expect(explanation.degradationDriver).toContain("The example assumes a 8.2%");
    expect(explanation.legs.some((leg) => leg.routeName === "Great Northern")).toBe(
      true,
    );
  });

  it("computes dual-pin couple overlap as max(Pin A, Pin B) and propagates unreachable cells", () => {
    const singleA = engine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: hubToPinInput(kingsCross),
      pinB: null,
      maxCutoffMins: 60,
    });
    const singleB = engine.computeIsochrone({
      requestId: 2,
      mode: "p90",
      trip: "morning",
      pinA: hubToPinInput(canaryWharf),
      pinB: null,
      maxCutoffMins: 60,
    });
    const couple = engine.computeIsochrone({
      requestId: 3,
      mode: "p90",
      trip: "morning",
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
      "morning",
      hubToPinInput(kingsCross),
      hubToPinInput(canaryWharf),
    );
    expect(explanation.pinBLegs).toBeDefined();
    expect(explanation.degradationDriver).toContain("The longer commute is for");
  });

  it("reconstructs evening journeys from the office to the home station", () => {
    const pin = hubToPinInput(canaryWharf);
    const home = engine.getStationHex("hatfield")!;
    const am = engine.explainHex(home, "scheduled", "morning", pin, null);
    const pm = engine.explainHex(home, "scheduled", "evening", pin, null);
    expect(am.legs[0]?.fromStop).toBe("Hatfield");
    expect(am.legs.at(-1)?.toStop).toBe("Canary Wharf");
    expect(pm.legs.length).toBeGreaterThan(1);
    expect(pm.legs[0]?.fromStop).toBe("Canary Wharf");
    expect(pm.legs.at(-1)?.toStop).toBe("Hatfield");
    for (let i = 1; i < pm.legs.length; i++) {
      expect(pm.legs[i]?.fromStop).toBe(pm.legs[i - 1]?.toStop);
    }
    expect(pm.degradationDriver).not.toContain("into Canary Wharf");
  });

  it("itemises interchanges in the direction of travel", () => {
    const pin = hubToPinInput(canaryWharf);
    const home = engine.getStationHex("hatfield")!;
    for (const trip of ["morning", "evening"] as const) {
      const { legs } = engine.explainHex(home, "scheduled", trip, pin, null);
      const changes = legs.filter((leg) => !leg.mode);
      expect(changes.length).toBeGreaterThan(0);
      expect(legs).toHaveLength(changes.length * 2 + 1);
      legs.forEach((leg, i) => {
        if (i % 2 === 0) return expect(leg.mode).toBeDefined();
        const at = legs[i - 1]!.toStop;
        expect(leg).toMatchObject({
          routeName: "Transfer", fromStop: at, toStop: at, durationMins: 4,
        });
      });
    }
  });

  it("adds the walk to the office, by station and all the way on foot", () => {
    const office = { ...hubToPinInput(kingsCross), officeWalkMins: 10 };
    const explain = (stationId: string, pin: PinInput) =>
      engine.explainHex(
        engine.getStationHex(stationId)!,
        ...(["p90", "morning", pin, null, undefined, "walk", 45] as const),
      );
    const [train, trainOn] = [hubToPinInput(kingsCross), office].map((pin) =>
      explain("hatfield", pin),
    );
    expect(train!.legs.length).toBeGreaterThan(0);
    expect(trainOn!.legs).toEqual(train!.legs);
    for (const mode of RELIABILITY_MODES) {
      expect(getModeMinutes(trainOn!, mode)).toBe(getModeMinutes(train!, mode)! + 10);
    }

    const { lat, lng } = kingsCross;
    const [homeLat, homeLng] = cellToLatLng(engine.getStationHex("farringdon")!);
    const onFoot = estimateDirectWalkMins(homeLat, homeLng, lat, lng) + 10;
    const walk = explain("farringdon", office);
    expect(walk.directWalkMins).toBe(onFoot);

    // Beside the station, only the walk to the office is left.
    const h3Index = engine.getStationHex("kings_cross")!;
    for (const pinB of [null, office]) {
      expect(
        engine.explainHex(h3Index, "p90", "morning", office, pinB).degradationDriver,
      ).toContain("directly to your office");
    }
  });

  /**
   * Run one exhaustive pass over all hubs and modes for both the leg-sum audit
   * and the computeIsochrone/explainHex parity check so each (hub, mode, hex)
   * is explained once instead of twice.
   */
  let hubAudit:
    | {
        checked: number;
        sumMismatches: string[];
        stationWalkMismatches: string[];
      }
    | undefined;
  const getHubAudit = () => {
    if (hubAudit) return hubAudit;
    const sum = (legs: readonly RouteLeg[], ...walks: number[]) =>
      legs.reduce((total, leg) => total + leg.durationMins, 0) +
      walks.reduce((total, walk) => total + walk, 0);
    const sumMismatches: string[] = [];
    const stationWalkMismatches: string[] = [];
    let checked = 0;

    const pins = OFFICE_HUBS.map(hubToPinInput);
    const snapWalks = pins.map((pin) => engine.resolvePin(pin).snapWalkMins!);
    const singleByHubMode = (hubIdx: number, mode: ReliabilityMode) =>
      engine.computeIsochrone({
        requestId: 1,
        mode,
        trip: "morning",
        pinA: pins[hubIdx]!,
        pinB: null,
        maxCutoffMins: 90,
      }).cells;

    for (const mode of ["scheduled", "p90"] as const) {
      const singles = OFFICE_HUBS.map((_, i) => singleByHubMode(i, mode));
      OFFICE_HUBS.forEach((hub, i) => {
        const nextIdx = (i + 1) % OFFICE_HUBS.length;
        const pinA = pins[i]!;
        const pinB = pins[nextIdx]!;
        const walkA = snapWalks[i]!;
        const walkB = snapWalks[nextIdx]!;
        const singleCells = singles[i]!;
        const { cells } = engine.computeIsochrone({
          requestId: 1,
          mode,
          trip: "morning",
          pinA,
          pinB,
          maxCutoffMins: 90,
        });
        for (let c = 0; c < cells.length; c++) {
          const cell = cells[c]!;
          const singleCell = singleCells[c]!;
          const pair = engine.explainHex(
            cell.h3Index,
            mode,
            "morning",
            pinA,
            pinB,
          );
          if (
            singleCell.bestStationName !== pair.pinAStationName ||
            singleCell.walkMins !== pair.pinAWalkMins
          ) {
            stationWalkMismatches.push(`${hub.id} ${mode} ${cell.h3Index}`);
          }
          if (cell.pinAMins == null || cell.pinBMins == null) continue;
          const a =
            pair.legs.length === 0 &&
            pair.directWalkMins !== undefined &&
            pair.directWalkMins <= DIRECT_WALK_CAP_MINS &&
            pair.pinAWalkMins === pair.directWalkMins
              ? pair.pinAWalkMins!
              : sum(pair.legs, pair.pinAWalkMins!, walkA);
          const b =
            pair.pinBLegs!.length === 0 &&
            pair.pinBDirectWalkMins !== undefined &&
            pair.pinBDirectWalkMins <= DIRECT_WALK_CAP_MINS &&
            pair.pinBWalkMins === pair.pinBDirectWalkMins
              ? pair.pinBWalkMins!
              : sum(pair.pinBLegs!, pair.pinBWalkMins!, walkB);
          const total = getModeMinutes(cell, mode);
          checked++;
          if (
            a !== cell.pinAMins ||
            b !== cell.pinBMins ||
            Math.max(a, b) !== total
          ) {
            sumMismatches.push(`${hub.id} ${mode} ${cell.h3Index}`);
          }
        }
      });
    }

    // Cover p50 across all hubs by pairing hubs (plus the odd hub single-pin,
    // which also exercises the single-pin explainHex path on every cell).
    const p50Singles = OFFICE_HUBS.map((_, i) => singleByHubMode(i, "p50"));
    for (let i = 0; i < OFFICE_HUBS.length; i += 2) {
      const cellsA = p50Singles[i]!;
      const pinA = pins[i]!;
      const hasPair = i + 1 < OFFICE_HUBS.length;
      const cellsB = hasPair ? p50Singles[i + 1]! : null;
      const pinB = hasPair ? pins[i + 1]! : null;
      for (let c = 0; c < cellsA.length; c++) {
        const cellA = cellsA[c]!;
        const explanation = engine.explainHex(
          cellA.h3Index,
          "p50",
          "morning",
          pinA,
          pinB,
        );
        const stationA = hasPair
          ? explanation.pinAStationName
          : explanation.bestStationName;
        const walkA = hasPair ? explanation.pinAWalkMins : explanation.walkMins;
        if (cellA.bestStationName !== stationA || cellA.walkMins !== walkA) {
          stationWalkMismatches.push(
            `${OFFICE_HUBS[i]!.id} p50 ${cellA.h3Index}`,
          );
        }
        if (cellsB) {
          const cellB = cellsB[c]!;
          if (
            cellB.bestStationName !== explanation.pinBStationName ||
            cellB.walkMins !== explanation.pinBWalkMins
          ) {
            stationWalkMismatches.push(
              `${OFFICE_HUBS[i + 1]!.id} p50 ${cellB.h3Index}`,
            );
          }
        }
      }
    }

    hubAudit = { checked, sumMismatches, stationWalkMismatches };
    return hubAudit;
  };

  it("itemises walks and legs that add up to the door-to-door total", () => {
    const { checked, sumMismatches } = getHubAudit();
    expect(checked).toBeGreaterThan(10_000);
    expect(sumMismatches).toEqual([]);
    // Checking every area can take GitHub longer than the usual 5 seconds.
  }, 20_000);

  it("matches the binding station and walk while retaining each partner's details", () => {
    const pinA = hubToPinInput(kingsCross);
    const pinB = hubToPinInput(canaryWharf);
    const { cells } = engine.computeIsochrone({
      requestId: 1, mode: "p90", trip: "morning", pinA, pinB, maxCutoffMins: 90,
    });
    const cell = cells.find(c => {
      if (c.pinAMins == null || c.pinBMins == null || c.pinAMins >= c.pinBMins) return false;
      const a = engine.explainHex(c.h3Index, "p90", "morning", pinA, null);
      return c.bestStationName !== a.bestStationName && c.walkMins !== a.walkMins;
    })!;
    expect(cell).toBeDefined();
    for (const [a,b] of [[pinA,pinB],[pinB,pinA]] as const) {
      const pair = engine.explainHex(cell.h3Index, "p90", "morning", a, b);
      const left = engine.explainHex(cell.h3Index, "p90", "morning", a, null);
      const right = engine.explainHex(cell.h3Index, "p90", "morning", b, null);
      expect(pair).toMatchObject({
        bestStationName: cell.bestStationName, walkMins: cell.walkMins,
        pinAStationName: left.bestStationName, pinAWalkMins: left.walkMins, legs: left.legs,
        pinBStationName: right.bestStationName, pinBWalkMins: right.walkMins, pinBLegs: right.legs,
      });
    }
  });

  it("propagates unreachable (null) in couple overlap combination", () => {
    expect(combineMaxMinutes(32, 48)).toBe(48);
    expect(combineMaxMinutes(55, 29)).toBe(55);
    expect(combineMaxMinutes(null, 40)).toBeNull();
    expect(combineMaxMinutes(40, null)).toBeNull();
    expect(combineMaxMinutes(null, null)).toBeNull();
  });

  it("rejects distant pins instead of capping their walk at 25 minutes", () => {
    expect(() => engine.resolvePin({
      lng: -0.454, lat: 51.47, label: "Heathrow",
    })).toThrow(/No demo station within a 25 min walk/);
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

  it("matches explainHex and computeIsochrone stations and walks across all hubs x 4 modes", () => {
    expect(getHubAudit().stationWalkMismatches).toEqual([]);
  }, 20_000);

  it("limits the changes in each commute without hiding slower routes", () => {
    const pinA = hubToPinInput(kingsCross);
    const pinB = hubToPinInput(canaryWharf);
    // Skip the optional arguments between the workplaces and the limit.
    const explain = (
      h3Index: string,
      mode: ReliabilityMode,
      trip: WeekdayTrip,
      workplaces: readonly [PinInput, PinInput | null],
      maxChanges: MaxChanges,
    ) => {
      const [a, b] = workplaces;
      const skipped = undefined;
      return engine.explainHex(h3Index, mode, trip, a, b, skipped, skipped, skipped, [], maxChanges);
    };
    const countRides = (legs: readonly RouteLeg[] = []) =>
      legs.filter((leg) => leg.mode).length;
    for (const mode of RELIABILITY_MODES) {
      const cellsWith = (maxChanges?: 0 | 1 | 2) =>
        engine.computeIsochrone({
          ...{ requestId: 1, mode, trip: "evening", pinA, pinB },
          ...{ maxCutoffMins: 90, maxChanges },
        }).cells;
      const any = cellsWith();
      let slower = 0;
      for (const maxChanges of [0, 1, 2] as const) {
        cellsWith(maxChanges).forEach((cell, index) => {
          const mins = getModeMinutes(cell, mode);
          const anyMins = getModeMinutes(any[index]!, mode);
          if (mins !== null) {
            expect(mins).toBeGreaterThanOrEqual(anyMins!);
            if (mins > anyMins!) slower += 1;
          }
          if (index % 25 !== 0) return;
          const explanation = explain(cell.h3Index, mode, "evening", [pinA, pinB], maxChanges);
          expect(getModeMinutes(explanation, mode)).toBe(mins);
          for (const legs of [explanation.legs, explanation.pinBLegs]) {
            expect(countRides(legs)).toBeLessThanOrEqual(maxChanges + 1);
          }
        });
      }
      expect(slower).toBeGreaterThan(0);
      expect(cellsWith()).toEqual(any);
    }

    // Keep a slower way to a station that needs fewer rides, as only that one
    // can finish this route within the limit.
    const liverpoolStreet = hubToPinInput(getOfficeHub("liverpool_street"));
    const viaBromleySouth = explain("89194ad0d3bffff", "p90", "morning", [liverpoolStreet, null], 1);
    expect(viaBromleySouth.scheduledMins).toBe(71);
    expect(countRides(viaBromleySouth.legs)).toBe(2);

    // Say why an area has no route, and leave occasional quick trips alone.
    const home = engine.getStationHex("hatfield")!;
    const direct = explain(home, "p90", "morning", [pinB, null], 0);
    const any = explain(home, "p90", "morning", [pinB, null], null);
    expect(direct.p90Mins).toBeNull();
    expect(direct.degradationDriver).toBe(
      "Unreachable within 150 min by a direct route to Canary Wharf on a bad day.",
    );
    expect(any.p90Mins).not.toBeNull();
    expect(direct.quickTrips).toEqual(any.quickTrips);
  });

  it("attributes couple overlap governance to the unreachable pin when one pin is reachable and one is unreachable", () => {
    // Far custom pin near Reading / West outer edge to force P90 unreachability (>150 min)
    // for outer eastern hexes while Stratford remains easily reachable.
    const farWestPin = {
      lng: -0.951,
      lat: 51.459,
      label: "Far West Office",
    };
    const stratfordPin = {
      lng: -0.0042,
      lat: 51.5416,
      label: "Stratford",
    };

    const isoA = engine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: stratfordPin,
      pinB: null,
      maxCutoffMins: 90,
    });
    const isoB = engine.computeIsochrone({
      requestId: 2,
      mode: "p90",
      trip: "morning",
      pinA: farWestPin,
      pinB: null,
      maxCutoffMins: 90,
    });

    const mapB = new Map(isoB.cells.map((c) => [c.h3Index, c]));
    const splitCell = isoA.cells.find((cellA) => {
      const cellB = mapB.get(cellA.h3Index);
      return (
        getModeMinutes(cellA, "p90") !== null &&
        cellB !== undefined &&
        getModeMinutes(cellB, "p90") === null
      );
    });

    expect(splitCell).toBeDefined();

    // Reachable Pin A + Unreachable Pin B -> Pin B must govern.
    const expAB = engine.explainHex(
      splitCell!.h3Index,
      "p90",
      "morning",
      stratfordPin,
      farWestPin,
    );
    expect(expAB.p90Mins).toBeNull();
    expect(expAB.pinBLegs).toEqual([]);
    expect(expAB.degradationDriver).toContain(
      `The longer commute is for ${farWestPin.label}`,
    );
    expect(expAB.degradationDriver).toContain("Unreachable");
    expect(expAB.degradationDriver).not.toContain("Walking distance directly");

    // Unreachable Pin A + Reachable Pin B -> Pin A must govern.
    const expBA = engine.explainHex(
      splitCell!.h3Index,
      "p90",
      "morning",
      farWestPin,
      stratfordPin,
    );
    expect(expBA.p90Mins).toBeNull();
    expect(expBA.legs).toEqual([]);
    expect(expBA.degradationDriver).toContain(
      `The longer commute is for ${farWestPin.label}`,
    );
    expect(expBA.degradationDriver).toContain("Unreachable");
    expect(expBA.degradationDriver).not.toContain("Walking distance directly");
  });

  it("never outputs walking-distance copy for an unreachable single-pin hex", () => {
    const farWestPin = {
      lng: -0.951,
      lat: 51.459,
      label: "Far West Office",
    };

    const iso = engine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: farWestPin,
      pinB: null,
      maxCutoffMins: 90,
    });

    const unreachable = iso.cells.find(
      (cell) => getModeMinutes(cell, "p90") === null,
    );
    expect(unreachable).toBeDefined();

    const explanation = engine.explainHex(
      unreachable!.h3Index,
      "p90",
      "morning",
      farWestPin,
      null,
    );
    expect(explanation.p90Mins).toBeNull();
    expect(explanation.legs).toEqual([]);
    expect(explanation.degradationDriver).toContain("Unreachable");
    expect(explanation.degradationDriver).not.toContain(
      "Walking distance directly",
    );
  });

  it("populates valid [lng, lat] coordinates for home, office, and every route leg", () => {
    const hatfieldHex = engine.getStationHex("hatfield")!;
    const [expectedLat, expectedLng] = cellToLatLng(hatfieldHex);
    const pinA = hubToPinInput(kingsCross);
    const pinB = hubToPinInput(canaryWharf);

    const morning = engine.explainHex(hatfieldHex, "p90", "morning", pinA, pinB);
    expect(morning.homeCoords).toEqual([expectedLng, expectedLat]);
    expect(morning.officeCoords).toEqual([pinA.lng, pinA.lat]);
    expect(morning.pinBOfficeCoords).toEqual([pinB.lng, pinB.lat]);
    expect(morning.legs.length).toBeGreaterThan(0);
    expect(morning.pinBLegs?.length).toBeGreaterThan(0);

    for (const leg of [...morning.legs, ...(morning.pinBLegs ?? [])]) {
      expect(leg.fromCoords).toBeDefined();
      expect(leg.toCoords).toBeDefined();
      expect(leg.fromCoords![0]).toBeGreaterThan(-1);
      expect(leg.fromCoords![0]).toBeLessThan(1);
      expect(leg.fromCoords![1]).toBeGreaterThan(51);
      expect(leg.fromCoords![1]).toBeLessThan(52.5);
      expect(leg.toCoords![0]).toBeGreaterThan(-1);
      expect(leg.toCoords![0]).toBeLessThan(1);
      expect(leg.toCoords![1]).toBeGreaterThan(51);
      expect(leg.toCoords![1]).toBeLessThan(52.5);
    }

    const evening = engine.explainHex(hatfieldHex, "p90", "evening", pinA, null);
    expect(evening.pinBOfficeCoords).toBeUndefined();
    expect(evening.legs[0]?.fromCoords).toEqual(morning.legs.at(-1)?.toCoords);
    expect(evening.legs.at(-1)?.toCoords).toEqual(morning.legs[0]?.fromCoords);
  });

  it("walks over 30 minutes to work only when Max Walk allows it", () => {
    const pins = OFFICE_HUBS.map(hubToPinInput);
    for (const mode of RELIABILITY_MODES) {
      let walkedToWork = 0;
      for (const pin of pins) {
        const at = (h3Index: string, maxAccessMins: number) =>
          engine.explainHex(
            h3Index, mode, "morning", pin, null, undefined, "walk", maxAccessMins,
          );
        const { cells } = engine.computeIsochrone({
          requestId: 1, pinA: pin, pinB: null, mode, trip: "morning",
          maxCutoffMins: 90, maxAccessMins: 45,
        });
        for (const { h3Index } of cells) {
          const [lat, lng] = cellToLatLng(h3Index);
          const direct = estimateDirectWalkMins(lat, lng, pin.lat, pin.lng);
          if (direct <= 30 || direct > 45) continue;
          const at45 = at(h3Index, 45);
          expect(at45.directWalkMins).toBe(direct);
          expect(getModeMinutes(at45, mode)!).toBeLessThanOrEqual(direct);
          if (at45.legs.length > 0) continue;
          walkedToWork += 1;
          expect(getModeMinutes(at45, mode)).toBe(direct);
          const at30 = at(h3Index, 30);
          const mins30 = getModeMinutes(at30, mode);
          if (mins30 !== null) {
            expect(at30.legs.length).toBeGreaterThan(0);
            expect(mins30).toBeGreaterThanOrEqual(direct);
          }
        }
      }
      expect(walkedToWork, mode).toBeGreaterThan(0);
    }
  });

  it("caps nearby commutes with direct walk and renders walk-only and alternative inspector views", () => {
    const farringdonHex = engine.getStationHex("farringdon")!;
    const kingsCrossPin = hubToPinInput(kingsCross);
    const resolvedKingsCross = engine.resolvePin(kingsCrossPin);
    const [farLat, farLng] = cellToLatLng(farringdonHex);
    const expectedFarWalk = estimateDirectWalkMins(
      farLat,
      farLng,
      kingsCrossPin.lat,
      kingsCrossPin.lng,
    );
    expect(expectedFarWalk).toBeLessThanOrEqual(DIRECT_WALK_CAP_MINS);

    // Transit is faster than direct walk on Weekday Scheduled from Farringdon to King's Cross.
    const transitExp = engine.explainHex(
      farringdonHex,
      "scheduled",
      "morning",
      kingsCrossPin,
      null,
    );
    expect(transitExp.directWalkMins).toBe(expectedFarWalk);
    expect(transitExp.legs.length).toBeGreaterThan(0);
    expect(transitExp.scheduledMins!).toBeLessThan(expectedFarWalk);
    expect(transitExp.p90Mins!).toBeLessThanOrEqual(expectedFarWalk);

    // Inspector renders the walk-only alternative note when transit is faster.
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    card.render(transitExp, "scheduled", "morning", resolvedKingsCross, null, "demo");
    const altNote = container.querySelector(".walk-alternative");
    expect(altNote?.textContent).toBe(
      `Walk-only alternative: about ${expectedFarWalk} min directly to King's Cross (no rail delay risk).`,
    );

    // Evening homebound flips "to" -> "from" in the walk-only alternative note.
    const eveningTransitExp = engine.explainHex(
      farringdonHex,
      "scheduled",
      "evening",
      kingsCrossPin,
      null,
    );
    card.render(eveningTransitExp, "scheduled", "evening", resolvedKingsCross, null, "demo");
    expect(container.querySelector(".walk-alternative")?.textContent).toBe(
      `Walk-only alternative: about ${expectedFarWalk} min directly from King's Cross (no rail delay risk).`,
    );

    // Find a nearby hex where P90 transit exceeds direct walk (Old Street -> Liverpool Street, ~16 min walk).
    const oldStreetHex = engine.getStationHex("old_street")!;
    const liverpoolStreetPin = hubToPinInput(getOfficeHub("liverpool_street"));
    const resolvedLiverpoolStreet = engine.resolvePin(liverpoolStreetPin);
    const [oldLat, oldLng] = cellToLatLng(oldStreetHex);
    const expectedOldStreetWalk = estimateDirectWalkMins(
      oldLat,
      oldLng,
      liverpoolStreetPin.lat,
      liverpoolStreetPin.lng,
    );
    expect(expectedOldStreetWalk).toBeLessThanOrEqual(DIRECT_WALK_CAP_MINS);

    const walkOnlyP90 = engine.explainHex(
      oldStreetHex,
      "p90",
      "morning",
      liverpoolStreetPin,
      null,
    );
    expect(walkOnlyP90.p90Mins).toBe(expectedOldStreetWalk);
    expect(walkOnlyP90.directWalkMins).toBe(expectedOldStreetWalk);
    expect(walkOnlyP90.legs).toEqual([]);
    expect(walkOnlyP90.walkMins).toBe(expectedOldStreetWalk);
    expect(walkOnlyP90.bestStationName).toBe("Liverpool Street");
    expect(walkOnlyP90.degradationDriver).toBe(
      `Walking distance directly to Liverpool Street (about ${expectedOldStreetWalk} min). No rail reliability penalty applies.`,
    );

    // Inspector renders a single clean walk row (no duplicate home/office walks) and no alternative note.
    card.render(walkOnlyP90, "p90", "morning", resolvedLiverpoolStreet, null, "demo");
    expect(container.querySelector(".inspector-card__meta")?.textContent).toContain(
      `${expectedOldStreetWalk} min direct walk`,
    );
    expect(container.querySelector(".inspector-card__meta")?.textContent).not.toContain(
      "direct walk home",
    );
    expect(container.querySelector(".inspector-card__meta")?.textContent).not.toContain(
      "walk to station",
    );
    const morningWalkRows = container.querySelectorAll(".leg-item");
    expect(morningWalkRows).toHaveLength(1);
    expect(morningWalkRows[0]?.textContent).toContain("Walk directly to Liverpool Street");
    expect(morningWalkRows[0]?.textContent).toContain(`${expectedOldStreetWalk} min`);
    expect(container.querySelector(".walk-alternative")).toBeNull();

    // Homebound walk-only renders "Walk directly home from <office>".
    const walkOnlyHome = engine.explainHex(
      oldStreetHex,
      "p90",
      "evening",
      liverpoolStreetPin,
      null,
    );
    expect(walkOnlyHome.legs).toEqual([]);
    expect(walkOnlyHome.degradationDriver).toBe(
      `Walking distance directly from Liverpool Street (about ${expectedOldStreetWalk} min). No rail reliability penalty applies.`,
    );
    card.render(walkOnlyHome, "p90", "evening", resolvedLiverpoolStreet, null, "demo");
    expect(container.querySelector(".inspector-card__meta")?.textContent).toContain(
      `${expectedOldStreetWalk} min direct walk home`,
    );
    const homeWalkRows = container.querySelectorAll(".leg-item");
    expect(homeWalkRows).toHaveLength(1);
    expect(homeWalkRows[0]?.textContent).toContain("Walk directly home from Liverpool Street");
    expect(homeWalkRows[0]?.textContent).toContain(`${expectedOldStreetWalk} min`);
    expect(container.querySelector(".walk-alternative")).toBeNull();

    // Distant hexes (> 35 min walk) omit directWalkMins and the alternative note.
    const hatfieldHex = engine.getStationHex("hatfield")!;
    const farExp = engine.explainHex(hatfieldHex, "p90", "morning", kingsCrossPin, null);
    expect(farExp.directWalkMins).toBeUndefined();
    expect(
      estimateDirectWalkMins(...cellToLatLng(hatfieldHex), kingsCrossPin.lat, kingsCrossPin.lng),
    ).toBeGreaterThan(DIRECT_WALK_ALTERNATIVE_MINS);
    card.render(farExp, "p90", "morning", resolvedKingsCross, null, "demo");
    expect(container.querySelector(".walk-alternative")).toBeNull();
  });

  it("renders couple-mode direct-walk headers, Pin B direct walks, and Pin B walk alternatives accurately", () => {
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});
    const findSection = (needle: string) =>
      Array.from(container.querySelectorAll("section.inspector-section")).find((s) =>
        s.querySelector("h5")?.textContent?.includes(needle),
      );

    // 1. Governing transit Pin A vs non-governing direct-walk Pin B sharing station name and walk minutes:
    // header must keep "min walk to station" and never mislabel the commute as a direct walk.
    const bankPin = hubToPinInput(getOfficeHub("bank_monument"));
    const liverpoolStreetPin = hubToPinInput(getOfficeHub("liverpool_street"));
    const resolvedBank = engine.resolvePin(bankPin);
    const resolvedLiverpoolStreet = engine.resolvePin(liverpoolStreetPin);
    const sharedStationHex = "89194ad30cfffff";

    const transitVsWalk = engine.explainHex(
      sharedStationHex,
      "scheduled",
      "morning",
      bankPin,
      liverpoolStreetPin,
    );
    expect(transitVsWalk.legs.length).toBeGreaterThan(0);
    expect(transitVsWalk.pinBLegs).toEqual([]);
    expect(transitVsWalk.bestStationName).toBe("Liverpool Street");
    expect(transitVsWalk.pinBStationName).toBe("Liverpool Street");
    expect(transitVsWalk.walkMins).toBe(transitVsWalk.pinBWalkMins);
    expect(transitVsWalk.pinBWalkMins).toBe(transitVsWalk.pinBDirectWalkMins);
    expect(transitVsWalk.scheduledMins!).toBeGreaterThan(transitVsWalk.walkMins!);

    card.render(
      transitVsWalk,
      "scheduled",
      "morning",
      resolvedBank,
      resolvedLiverpoolStreet,
      "demo",
    );
    const sharedMeta = container.querySelector(".inspector-card__meta")?.textContent ?? "";
    expect(sharedMeta).toContain(`${transitVsWalk.walkMins} min walk to station`);
    expect(sharedMeta).not.toContain("min direct walk");

    // 2. Couple-mode governing Pin B direct walk: header renders "min direct walk"
    // and Pin B renders a single direct-walk leg row without a walk-only alternative note.
    const oldStreetHex = engine.getStationHex("old_street")!;
    const oldStreetPin = {
      lng: -0.0873,
      lat: 51.5263,
      label: "Old Street",
    };
    const resolvedOldStreet = engine.resolvePin(oldStreetPin);

    const pinBGovernsWalk = engine.explainHex(
      oldStreetHex,
      "p90",
      "morning",
      oldStreetPin,
      liverpoolStreetPin,
    );
    expect(pinBGovernsWalk.pinBLegs).toEqual([]);
    expect(pinBGovernsWalk.bestStationName).toBe("Liverpool Street");
    expect(pinBGovernsWalk.walkMins).toBe(pinBGovernsWalk.pinBDirectWalkMins);
    expect(pinBGovernsWalk.p90Mins).toBe(pinBGovernsWalk.walkMins);

    card.render(
      pinBGovernsWalk,
      "p90",
      "morning",
      resolvedOldStreet,
      resolvedLiverpoolStreet,
      "demo",
    );
    const pinBGovernsMeta = container.querySelector(".inspector-card__meta")?.textContent ?? "";
    expect(pinBGovernsMeta).toContain(`${pinBGovernsWalk.walkMins} min direct walk`);
    expect(pinBGovernsMeta).not.toContain("walk to station");

    const pinBWalkSection = findSection("Workplace B");
    expect(pinBWalkSection).toBeDefined();
    const pinBWalkRows = pinBWalkSection!.querySelectorAll(".leg-item");
    expect(pinBWalkRows).toHaveLength(1);
    expect(pinBWalkRows[0]?.textContent).toContain("Walk directly to Liverpool Street");
    expect(pinBWalkRows[0]?.textContent).toContain(`${pinBGovernsWalk.walkMins} min`);
    expect(pinBWalkSection!.querySelector(".walk-alternative")).toBeNull();

    // 3. Couple-mode Pin B walk-only alternative note when Pin B uses transit within 35 min walk.
    const farringdonHex = engine.getStationHex("farringdon")!;
    const canaryWharfPin = hubToPinInput(canaryWharf);
    const kingsCrossPin = hubToPinInput(kingsCross);
    const resolvedCanaryWharf = engine.resolvePin(canaryWharfPin);
    const resolvedKingsCross = engine.resolvePin(kingsCrossPin);

    const pinBAltExp = engine.explainHex(
      farringdonHex,
      "scheduled",
      "morning",
      canaryWharfPin,
      kingsCrossPin,
    );
    expect(pinBAltExp.directWalkMins).toBeUndefined();
    expect(pinBAltExp.pinBLegs!.length).toBeGreaterThan(0);
    expect(pinBAltExp.pinBDirectWalkMins).toBeDefined();
    expect(pinBAltExp.pinBDirectWalkMins!).toBeLessThanOrEqual(
      DIRECT_WALK_ALTERNATIVE_MINS,
    );

    card.render(
      pinBAltExp,
      "scheduled",
      "morning",
      resolvedCanaryWharf,
      resolvedKingsCross,
      "demo",
    );
    const pinASection = findSection("Workplace A");
    const pinBAltSection = findSection("Workplace B");
    expect(pinASection?.querySelector(".walk-alternative")).toBeNull();
    expect(pinBAltSection?.querySelector(".walk-alternative")?.textContent).toBe(
      `Walk-only alternative: about ${pinBAltExp.pinBDirectWalkMins} min directly to King's Cross (no rail delay risk).`,
    );

    // Evening homebound flips "to" -> "from" on Pin B's walk-only alternative note.
    const pinBAltEvening = engine.explainHex(
      farringdonHex,
      "scheduled",
      "evening",
      canaryWharfPin,
      kingsCrossPin,
    );
    card.render(
      pinBAltEvening,
      "scheduled",
      "evening",
      resolvedCanaryWharf,
      resolvedKingsCross,
      "demo",
    );
    expect(findSection("Workplace B")?.querySelector(".walk-alternative")?.textContent).toBe(
      `Walk-only alternative: about ${pinBAltEvening.pinBDirectWalkMins} min directly from King's Cross (no rail delay risk).`,
    );
  });

  it("populates ordered bedroom rent bands (1bed < all <= 2bed < 3bed) on cells and explanations", () => {
    const pin = hubToPinInput(kingsCross);
    const iso = engine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: pin,
      pinB: null,
      maxCutoffMins: 60,
    });

    for (const cell of iso.cells) {
      expect(cell.medianRent1BedGbp).toBeDefined();
      expect(cell.medianRent2BedGbp).toBeDefined();
      expect(cell.medianRent3BedGbp).toBeDefined();
      expect(cell.medianRent1BedGbp! % 10).toBe(0);
      expect(cell.medianRent2BedGbp! % 10).toBe(0);
      expect(cell.medianRent3BedGbp! % 10).toBe(0);
      expect(cell.medianRent1BedGbp!).toBeLessThan(cell.medianRentGbp);
      expect(cell.medianRentGbp).toBeLessThanOrEqual(cell.medianRent2BedGbp!);
      expect(cell.medianRent2BedGbp!).toBeLessThan(cell.medianRent3BedGbp!);
    }

    const centralHex = engine.getStationHex("kings_cross")!;
    const centralExp = engine.explainHex(centralHex, "p90", "morning", pin, null);
    expect(centralExp.medianRent1BedGbp!).toBeGreaterThanOrEqual(2000);
    expect(centralExp.medianRent1BedGbp!).toBeLessThanOrEqual(2500);
    expect(centralExp.medianRent1BedGbp!).toBeLessThan(centralExp.medianRentGbp);
    expect(centralExp.medianRentGbp).toBeLessThanOrEqual(
      centralExp.medianRent2BedGbp!,
    );
    expect(centralExp.medianRent2BedGbp!).toBeLessThan(
      centralExp.medianRent3BedGbp!,
    );

    const pinB = hubToPinInput(canaryWharf);
    const coupleIso = engine.computeIsochrone({
      requestId: 2,
      mode: "p90",
      trip: "morning",
      pinA: pin,
      pinB,
      maxCutoffMins: 60,
    });
    const singleCentralCell = iso.cells.find(
      (cell) => cell.h3Index === centralHex,
    );
    const coupleCentralCell = coupleIso.cells.find(
      (cell) => cell.h3Index === centralHex,
    );
    expect(singleCentralCell).toBeDefined();
    expect(coupleCentralCell).toBeDefined();
    expect(coupleCentralCell!.medianRentGbp).toBe(
      singleCentralCell!.medianRentGbp,
    );
    expect(coupleCentralCell!.medianRent1BedGbp).toBe(
      singleCentralCell!.medianRent1BedGbp,
    );
    expect(coupleCentralCell!.medianRent2BedGbp).toBe(
      singleCentralCell!.medianRent2BedGbp,
    );
    expect(coupleCentralCell!.medianRent3BedGbp).toBe(
      singleCentralCell!.medianRent3BedGbp,
    );

    const coupleExp = engine.explainHex(centralHex, "p90", "morning", pin, pinB);
    expect(coupleExp.medianRentGbp).toBe(centralExp.medianRentGbp);
    expect(coupleExp.medianRent1BedGbp).toBe(centralExp.medianRent1BedGbp);
    expect(coupleExp.medianRent2BedGbp).toBe(centralExp.medianRent2BedGbp);
    expect(coupleExp.medianRent3BedGbp).toBe(centralExp.medianRent3BedGbp);

    // Verify inspector labels across bedroom bands for both demo and wasm engines.
    const resolved = engine.resolvePin(pin);
    const container = document.createElement("aside");
    const card = new HexInspectorCard(container, () => {});

    for (const [band, metric] of [
      ["1bed", "1-Bed"],
      ["2bed", "2-Bed"],
      ["3bed", "3-Bed"],
      ["all", "All-Sizes"],
    ] as const) {
      card.render(centralExp, "p90", "morning", resolved, null, "demo", undefined, band);
      const demoLabels = [
        ...container.querySelectorAll(".housing-metric__label"),
      ].map((node) => node.textContent);
      expect(demoLabels).toEqual([
        `Illustrative ${metric} Rent`,
        "Illustrative Sold Price (all types)",
      ]);

      card.render(centralExp, "p90", "morning", resolved, null, "wasm", undefined, band);
      const wasmLabels = [
        ...container.querySelectorAll(".housing-metric__label"),
      ].map((node) => node.textContent);
      expect(wasmLabels).toEqual([
        `Typical ${metric} Rent`,
        "Typical Sold Price (all types)",
      ]);
    }
  });

  it("filters by maxAccessMins, expands reach with cycle mode, and takes the minimum in both mode", () => {
    const pin = hubToPinInput(kingsCross);
    const walk30 = engine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: pin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "walk",
      maxAccessMins: 30,
    });
    const walk5 = engine.computeIsochrone({
      requestId: 2,
      mode: "p90",
      trip: "morning",
      pinA: pin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "walk",
      maxAccessMins: 5,
    });
    const cycle10 = engine.computeIsochrone({
      requestId: 3,
      mode: "p90",
      trip: "morning",
      pinA: pin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "cycle",
      maxAccessMins: 10,
    });
    const walk10 = engine.computeIsochrone({
      requestId: 4,
      mode: "p90",
      trip: "morning",
      pinA: pin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "walk",
      maxAccessMins: 10,
    });
    const both10 = engine.computeIsochrone({
      requestId: 5,
      mode: "p90",
      trip: "morning",
      pinA: pin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "walk,cycle",
      maxAccessMins: 10,
    });

    const reachableCount = (cells: typeof walk30.cells) =>
      cells.filter((cell) => cell.p90Mins !== null).length;

    expect(reachableCount(walk5.cells)).toBeLessThan(
      reachableCount(walk30.cells),
    );
    expect(reachableCount(cycle10.cells)).toBeGreaterThan(
      reachableCount(walk10.cells),
    );

    const walkMap = new Map(walk10.cells.map((c) => [c.h3Index, c]));
    const cycleMap = new Map(cycle10.cells.map((c) => [c.h3Index, c]));
    let sawWalkFaster = false;
    let sawCycleFaster = false;

    for (const cell of both10.cells) {
      const w = walkMap.get(cell.h3Index)!.p90Mins;
      const c = cycleMap.get(cell.h3Index)!.p90Mins;
      const expected =
        w === null ? c : c === null ? w : Math.min(w, c);
      expect(cell.p90Mins).toBe(expected);
      if (w !== null && c !== null && w < c) {
        sawWalkFaster = true;
      }
      if (c !== null && (w === null || c < w)) {
        sawCycleFaster = true;
      }
    }
    expect(sawWalkFaster).toBe(true);
    expect(sawCycleFaster).toBe(true);

    // Right at Hatfield station: walking (1 min) beats cycling (3 min with lock overhead).
    const stationHex = engine.getStationHex("hatfield")!;
    const walkStationCell = walk10.cells.find((c) => c.h3Index === stationHex);
    const cycleStationCell = cycle10.cells.find((c) => c.h3Index === stationHex);
    const bothStationCell = both10.cells.find((c) => c.h3Index === stationHex);
    expect(walkStationCell?.accessMode).toBe("walk");
    expect(cycleStationCell?.accessMode).toBe("cycle");
    expect(bothStationCell?.accessMode).toBe("walk");

    const bothAtStation = engine.explainHex(
      stationHex,
      "p90",
      "morning",
      pin,
      null,
      undefined,
      "walk,cycle",
      30,
    );
    expect(bothAtStation.accessMode).toBe("walk");
    expect(bothAtStation.pinAAccessMode).toBe("walk");

    // Outer hex where cycling is strictly faster than walking.
    const cycleFasterCell = both10.cells.find((cell) => {
      const w = walkMap.get(cell.h3Index)!.p90Mins;
      const c = cycleMap.get(cell.h3Index)!.p90Mins;
      return c !== null && (w === null || c < w);
    })!;
    expect(cycleFasterCell.accessMode).toBe("cycle");

    const coupleCycleIso = engine.computeIsochrone({
      requestId: 6,
      mode: "p90",
      trip: "morning",
      pinA: pin,
      pinB: hubToPinInput(canaryWharf),
      maxCutoffMins: 60,
      accessMode: "cycle",
      maxAccessMins: 10,
    });
    expect(
      coupleCycleIso.cells.find((c) => c.h3Index === cycleFasterCell.h3Index)
        ?.accessMode,
    ).toBe("cycle");
    const bothOuter = engine.explainHex(
      cycleFasterCell.h3Index,
      "p90",
      "morning",
      pin,
      null,
      undefined,
      "walk,cycle",
      10,
    );
    expect(bothOuter.accessMode).toBe("cycle");
    expect(bothOuter.pinAAccessMode).toBe("cycle");

    const coupleCycle = engine.explainHex(
      cycleFasterCell.h3Index,
      "p90",
      "morning",
      pin,
      hubToPinInput(canaryWharf),
      undefined,
      "cycle",
      10,
    );
    expect(coupleCycle.accessMode).toBe("cycle");
    expect(coupleCycle.pinAAccessMode).toBe("cycle");
    expect(coupleCycle.pinBAccessMode).toBe("cycle");

    // A hex excluded by maxAccessMins explains the access limit rather than 150-min unreachability.
    const excludedByWalk5 = walk30.cells.find((cell) => {
      const at5 = walk5.cells.find((c) => c.h3Index === cell.h3Index);
      return cell.p90Mins !== null && at5?.p90Mins === null;
    });
    expect(excludedByWalk5).toBeDefined();

    const walkLimitExp = engine.explainHex(
      excludedByWalk5!.h3Index,
      "p90",
      "morning",
      pin,
      null,
      undefined,
      "walk",
      5,
    );
    expect(walkLimitExp.p90Mins).toBeNull();
    expect(walkLimitExp.degradationDriver).toBe(
      "No station within your 5-minute walk limit to King's Cross on a bad day.",
    );

    const cycleLimitExp = engine.explainHex(
      excludedByWalk5!.h3Index,
      "p90",
      "evening",
      pin,
      null,
      undefined,
      "cycle",
      1,
    );
    expect(cycleLimitExp.p90Mins).toBeNull();
    expect(cycleLimitExp.degradationDriver).toBe(
      "No station within your 1-minute cycle limit from King's Cross on a bad day.",
    );

    const bothLimitExp = engine.explainHex(
      excludedByWalk5!.h3Index,
      "p90",
      "morning",
      pin,
      null,
      undefined,
      "walk,cycle",
      0,
    );
    expect(bothLimitExp.p90Mins).toBeNull();
    expect(bothLimitExp.degradationDriver).toBe(
      "No station within your 0-minute walk or cycle limit to King's Cross on a bad day.",
    );
  });

  it("populates deterministic sold-price sample metadata on explanations without bloating isochrone cells", () => {
    const pinA = hubToPinInput(kingsCross);
    const pinB = hubToPinInput(canaryWharf);
    const hex = engine.getStationHex("finsbury_park")!;
    const minDays = Date.UTC(2026, 0, 1) / 86_400_000;
    const maxDays = Date.UTC(2026, 11, 31) / 86_400_000;

    const single = engine.explainHex(hex, "p90", "morning", pinA, null);
    const singleRepeat = engine.explainHex(hex, "p90", "morning", pinA, null);
    const couple = engine.explainHex(hex, "p90", "morning", pinA, pinB);

    expect(single.medianPriceKGbp).toBeGreaterThan(0);
    expect(single.priceSalesCount).toBeGreaterThanOrEqual(8);
    expect(single.priceSalesCount).toBeLessThanOrEqual(42);
    expect(single.lastSoldDays).toBeGreaterThanOrEqual(minDays);
    expect(single.lastSoldDays).toBeLessThanOrEqual(maxDays);

    expect(singleRepeat.priceSalesCount).toBe(single.priceSalesCount);
    expect(singleRepeat.lastSoldDays).toBe(single.lastSoldDays);
    expect(couple.priceSalesCount).toBe(single.priceSalesCount);
    expect(couple.lastSoldDays).toBe(single.lastSoldDays);

    const iso = engine.computeIsochrone({
      requestId: 99,
      mode: "p90",
      trip: "morning",
      pinA,
      pinB: null,
      maxCutoffMins: 60,
    });
    const cell = iso.cells.find((c) => c.h3Index === hex)!;
    expect("priceSalesCount" in cell).toBe(false);
    expect("lastSoldDays" in cell).toBe(false);
  });

  it("populates realistic deterministic illustrative crime rates, percentiles, and category breakdowns", () => {
    const pinA = hubToPinInput(kingsCross);
    const iso = engine.computeIsochrone({
      requestId: 101,
      mode: "p90",
      trip: "morning",
      pinA,
      pinB: null,
      maxCutoffMins: 60,
    });

    const cellByHex = new Map(iso.cells.map((c) => [c.h3Index, c]));
    for (const cell of iso.cells) {
      expect(cell.crimeRatePer1k).toBeGreaterThan(15);
      expect("crimePercentile" in cell).toBe(false);
      expect("crimeHighFootfall" in cell).toBe(false);
    }

    const richmondHex = engine.getStationHex("richmond")!;
    const brixtonHex = engine.getStationHex("brixton")!;
    const kingsCrossHex = engine.getStationHex("kings_cross")!;

    const richmondCell = cellByHex.get(richmondHex)!;
    const brixtonCell = cellByHex.get(brixtonHex)!;
    const kingsCrossCell = cellByHex.get(kingsCrossHex)!;

    expect(richmondCell.crimeRatePer1k!).toBeLessThan(50);
    expect(brixtonCell.crimeRatePer1k!).toBeGreaterThan(55);
    expect(brixtonCell.crimeRatePer1k!).toBeLessThan(110);
    expect(kingsCrossCell.crimeRatePer1k!).toBeGreaterThan(115);

    const richmondCrime = engine.explainHex(
      richmondHex,
      "p90",
      "morning",
      pinA,
      null,
    ).crime!;
    const brixtonCrime = engine.explainHex(
      brixtonHex,
      "p90",
      "morning",
      pinA,
      null,
    ).crime!;
    const kingsCrossCrime = engine.explainHex(
      kingsCrossHex,
      "p90",
      "morning",
      pinA,
      null,
    ).crime!;

    expect(richmondCrime.highFootfall).toBe(false);
    expect(kingsCrossCrime.highFootfall).toBe(true);
    expect(richmondCrime.percentileRank).toBeLessThan(
      brixtonCrime.percentileRank,
    );
    expect(brixtonCrime.percentileRank).toBeLessThan(
      kingsCrossCrime.percentileRank,
    );

    for (const crime of [richmondCrime, brixtonCrime, kingsCrossCrime]) {
      expect(crime.percentileRank).toBeGreaterThanOrEqual(1);
      expect(crime.percentileRank).toBeLessThanOrEqual(100);
      expect(crime.monthsCovered).toBe(12);
      expect(crime.latestYearMonth).toBe(2026 * 12 + 9);
      expect(crime.totalRatePer1k).toBeGreaterThanOrEqual(
        crime.residentialRatePer1k,
      );
      const sumX10 = Math.round(
        (crime.violenceRatePer1k +
          crime.asbOrderRatePer1k +
          crime.burglaryRobberyRatePer1k +
          crime.vehicleRatePer1k) *
          10,
      );
      expect(sumX10).toBe(Math.round(crime.residentialRatePer1k * 10));
    }
  });

  it("assigns identical crime rates the exact same percentile rank", () => {
    const pinA = hubToPinInput(kingsCross);
    const iso = engine.computeIsochrone({
      requestId: 102,
      mode: "p90",
      trip: "morning",
      pinA,
      pinB: null,
      maxCutoffMins: 60,
    });

    const percentileByRate = new Map<number, number>();
    let tiedPairs = 0;
    for (const cell of iso.cells) {
      const crime = engine.explainHex(
        cell.h3Index,
        "p90",
        "morning",
        pinA,
        null,
      ).crime!;
      expect(crime.percentileRank).toBeGreaterThanOrEqual(1);
      expect(crime.percentileRank).toBeLessThanOrEqual(100);
      expect(crime.residentialRatePer1k).toBe(cell.crimeRatePer1k);
      const rate = crime.residentialRatePer1k;
      const pct = crime.percentileRank;
      const existing = percentileByRate.get(rate);
      if (existing === undefined) {
        percentileByRate.set(rate, pct);
      } else {
        tiedPairs += 1;
        expect(pct).toBe(existing);
      }
    }
    expect(tiedPairs).toBeGreaterThan(0);

    // Percentiles must be non-decreasing with residential crime rate.
    const sortedRates = [...percentileByRate.entries()].sort(
      (a, b) => a[0] - b[0],
    );
    for (let i = 1; i < sortedRates.length; i += 1) {
      expect(sortedRates[i]![1]).toBeGreaterThanOrEqual(sortedRates[i - 1]![1]);
    }
  });
});
