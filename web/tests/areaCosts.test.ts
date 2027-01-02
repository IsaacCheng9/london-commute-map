import { cellToLatLng } from "h3-js";
import { describe, expect, it, vi } from "vitest";
import {
  getAreaTotals,
  getAreaTravel,
  getMonthlyTotal,
  getTravelCost,
} from "../src/ui/monthlyCost";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import type { RemoteSnapshotBundle } from "../src/worker/snapshotClient";
import {
  ACCESS_MODES,
  getOfficeHub,
  getRentForBand,
  hubToPinInput,
  isHomebound,
  resolveCommuteTimes,
  type AreaFigures,
  type AreaRoutesRequest,
  type AreaTravel,
  type HexCommuteCell,
  type RouteLeg,
  type WorkerResponse,
} from "../src/worker/types";
import { WasmEngine } from "../src/worker/wasmEngine";
import { readGoldenTimetable } from "./goldenTimetable";

const kingsCross = hubToPinInput(getOfficeHub("kings_cross"));
const canaryWharf = hubToPinInput(getOfficeHub("canary_wharf"));
const options = { officeDays: 5, railcard: "anytime" } as const;

/** Vary what decides a route or its price, one setting at a time or more. */
const REQUESTS: readonly AreaRoutesRequest[] = [
  { mode: "p90", trip: "morning", pinA: kingsCross, pinB: null },
  { mode: "scheduled", trip: "evening", pinA: canaryWharf, pinB: null },
  {
    mode: "p50",
    trip: "morning",
    pinA: kingsCross,
    pinB: canaryWharf,
    maxChanges: 1,
  },
  { mode: "p90", trip: "morning", pinA: kingsCross, pinB: canaryWharf },
  {
    mode: "p90",
    trip: "evening",
    pinA: canaryWharf,
    pinB: kingsCross,
    eveningDepartMins: 19 * 60,
    accessMode: "cycle",
    maxAccessMins: 10,
    maxChanges: 0,
  },
  {
    ...{ mode: "p90", trip: "morning", accessMode: "walk,drive" },
    ...{ pinA: kingsCross, pinB: null },
  },
  {
    ...{ mode: "scheduled", trip: "evening", accessMode: "walk,drive" },
    ...{ pinA: kingsCross, pinB: canaryWharf },
  },
];

/** Price one area the way its details do. */
function priceDetails(
  engine: Pick<LondonDemoEngine | WasmEngine, "explainHex">,
  h3Index: string,
  request: AreaRoutesRequest,
) {
  const explanation = engine.explainHex(
    h3Index,
    request.mode,
    request.trip,
    request.pinA,
    request.pinB,
    request,
    request.accessMode,
    request.maxAccessMins,
    [],
    request.maxChanges,
    request.includeHighSpeed,
  );
  const cost = getTravelCost(explanation, Boolean(request.pinB), {
    ...options,
    times: resolveCommuteTimes(request),
    homebound: isHomebound(request.trip),
  });
  return { explanation, travelGbp: cost.gbp };
}

function priceAreas(
  engine: Pick<LondonDemoEngine | WasmEngine, "areaRoutes">,
  request: AreaRoutesRequest,
): AreaTravel {
  return getAreaTravel(engine.areaRoutes(request), {
    ...options,
    times: resolveCommuteTimes(request),
    homebound: isHomebound(request.trip),
  });
}

const demoEngine = new LondonDemoEngine();
const demoAreaFigures = demoEngine.getAreaFigures();

describe("travel for every area", () => {
  it.each(REQUESTS)("matches area details in demo mode (%#)", (request) => {
    const travel = priceAreas(demoEngine, request);
    const { cells } = demoEngine.computeIsochrone({
      ...request,
      requestId: 1,
      maxCutoffMins: 60,
    });
    const totals = getAreaTotals(cells, travel, demoAreaFigures, "2bed");
    const mismatches: string[] = [];
    let known = 0;
    for (const [i, cell] of cells.entries()) {
      const { explanation, travelGbp } = priceDetails(
        demoEngine,
        cell.h3Index,
        request,
      );
      const expectedTravel = travelGbp ?? NaN;
      const shown = getMonthlyTotal(
        getRentForBand(explanation, "2bed"),
        explanation.neighbourhood?.councilTaxBandDGbp,
        travelGbp,
      );
      const expectedTotal = shown?.complete ? shown.gbp : undefined;
      if (
        travel.h3Indexes[i] !== cell.h3Index ||
        !Object.is(travel.travelGbp[i], expectedTravel) ||
        totals.get(cell.h3Index) !== expectedTotal
      ) {
        mismatches.push(cell.h3Index);
      }
      known += shown?.complete ? 1 : 0;
    }
    expect(mismatches).toEqual([]);
    expect(known).toBeGreaterThan(20);
  });

  it.each(REQUESTS)("matches area details with the routing engine (%#)", (request) => {
    const { engine, hexes, router, passedStops, drives } = makeEngine();
    // Put one workplace by a station and a closer bus stop, so that each area
    // picks its own.
    const [lat, lng] = cellToLatLng(hexes[1]!);
    for (const pinA of [request.pinA, { lat, lng, label: "Pin" }]) {
      const moved = { ...request, pinA };
      if (request.accessMode === "walk,drive") {
        engine.addDrives(drives, engine);
      }
      const travel = priceAreas(engine, moved);
      const prices = hexes.map(
        (hex) => priceDetails(engine, hex, moved).travelGbp ?? NaN,
      );
      expect([...travel.travelGbp]).toEqual(prices);
      expect(prices.some(Number.isNaN)).toBe(true);
      expect(new Set(prices).size).toBeGreaterThan(2);
    }
    // Look up trains in the same part of the timetable as area details.
    expect(new Set(passedStops.mock.calls.map(([, mask]) => mask))).toEqual(
      new Set([request.trip === "morning" ? 1 : 4]),
    );
    // Give the batch the same question as each area's details.
    const [, stop, ...args] =
      router.explain_hex_with_access.mock.calls.at(-1)!;
    const [direction, time, mask] = args;
    expect(router.hex_routes_with_access.mock.calls).toContainEqual([
      stop,
      direction,
      time,
      mask,
      ...args.slice(5),
    ]);
  });

  it("counts parking on every kind of day, and only for areas that drive", () => {
    const { engine, hexes, drives } = makeEngine();
    engine.addDrives(drives, engine);
    const parking = (request: AreaRoutesRequest) => {
      const free = { ...options, parkingGbp: 0 };
      const [paid, unpaid] = [options, free].map(
        (prices) =>
          getAreaTravel(engine.areaRoutes(request), prices).travelGbp,
      );
      return hexes.slice(0, 4).map((hex, i) => {
        const { explanation } = priceDetails(engine, hex, request);
        expect(paid![i]).toBe(getTravelCost(explanation, false, options).gbp);
        return [explanation.accessMode, paid![i]! > unpaid![i]!];
      });
    };
    for (const mode of ["scheduled", "p50", "p90"] as const) {
      const request = { ...REQUESTS[0]!, mode, maxAccessMins: 20 };
      expect(parking({ ...request, accessMode: "walk,drive" })).toEqual([
        ["walk", false],
        ["drive", true],
        ["walk", false],
        ["drive", true],
      ]);
      expect(parking({ ...request, accessMode: "walk" }).flat()).not.toContain(true);
    }
  });

  it("names the station people walk to, however near a drive is", () => {
    const { engine, hexes, drives } = makeEngine();
    const snapshot = {
      ...drives.snapshot,
      stationEdgeOffsets: Uint32Array.of(0, 0, 2, 2),
      edgeHexIds: Uint16Array.of(0, 2),
      edgeWalkMins: Uint8Array.of(1, 9),
    };
    engine.addDrives({ ...drives, snapshot }, engine);
    const { cells } = engine.computeIsochrone({
      ...REQUESTS[0]!,
      ...{ requestId: 1, maxCutoffMins: 90, accessMode: "walk,drive" },
    });
    const names = [0, 2].map(
      (i) => cells.find((cell) => cell.h3Index === hexes[i])!.nearestStationName,
    );
    expect(names).toEqual(["Canary Wharf", "King's Cross St. Pancras"]);
  });

  it("refuses drive times whose stations are in another order", () => {
    const [rail, bus] = [makeEngine(), makeEngine()];
    vi.spyOn(rail.engine, "stopName").mockReturnValue("Elsewhere");
    expect(() => bus.engine.addDrives(bus.drives, rail.engine)).toThrow(
      "other stations",
    );
  });

  it("keeps each trip's own stops when one engine prices both", () => {
    const { engine, hexes } = makeEngine();
    const [lat, lng] = cellToLatLng(hexes[1]!);
    const request = { ...REQUESTS[0]!, pinA: { lat, lng, label: "Pin" } };
    // Price both trips first, so that the second finds the first one cached.
    const priced = (["morning", "evening"] as const).map((trip) => {
      const asked = { ...request, trip };
      return { asked, travel: priceAreas(engine, asked) };
    });
    for (const { asked, travel } of priced) {
      expect([...travel.travelGbp]).toEqual(
        hexes.map(
          (hex) => priceDetails(engine, hex, asked).travelGbp ?? NaN,
        ),
      );
    }
  });
});

describe("a searched workplace", () => {
  it.each(REQUESTS)("counts the engine's walk from its best stop once (%#)", (request) => {
    const { engine, hexes, router } = makeEngine();
    const WORKPLACE = 3;
    const workplace_stop = vi.fn(() => WORKPLACE);
    Object.assign(router, {
      workplace_stop,
      stops_near: () => [0, 6, 2, 9],
      ride_timing: vi.fn(),
    });
    // Mark the workplace by a walk that has no name at that end.
    const explain = router.explain_hex_with_access.getMockImplementation()!;
    const list = router.hex_routes_with_access.getMockImplementation()!;
    const addWalk = (legs: ReturnType<typeof explain>["legs"], direction: number) => {
      if (legs.length === 0) return legs;
      const station = direction === 0 ? legs.at(-1)!.to_stop_name : legs[0]!.from_stop_name;
      const walk = {
        ...legs[0]!,
        kind: "Transfer" as unknown as "Transit",
        from_stop_name: direction === 0 ? station : "",
        to_stop_name: direction === 0 ? "" : station,
        duration_mins: 6,
      };
      return direction === 0 ? [...legs, walk] : [walk, ...legs];
    };
    router.explain_hex_with_access.mockImplementation((...args) => {
      const found = explain(...args);
      return args[1] === WORKPLACE
        ? { ...found, departure_mins: 490, legs: addWalk(found.legs, args[2]) }
        : found;
    });
    router.hex_routes_with_access.mockImplementation((...args) => {
      const found = list(...args);
      return args[0] === WORKPLACE
        ? { ...found, routes: found.routes.map((legs) => addWalk(legs, args[1])) }
        : found;
    });

    const [lat, lng] = cellToLatLng(hexes[1]!);
    const pin = { lat, lng, label: "Pin" };
    for (const pins of [
      { pinA: pin, pinB: request.pinB },
      { pinA: request.pinA, pinB: pin },
    ]) {
      const asked = { ...request, ...pins };
      const side = pins.pinA === pin ? "A" : "B";
      const { cells, ...map } = engine.computeIsochrone({
        ...asked,
        requestId: 1,
        maxCutoffMins: 90,
      });
      const routes = engine.areaRoutes(asked);
      const [ids, shown] =
        side === "A" ? [routes.pinA, map.pinA] : [routes.pinB!, map.pinB!];
      expect(shown).toMatchObject({
        snappedStationName: "the quickest station or stop nearby",
        snapWalkMins: 0,
      });
      const byArea = new Map(cells.map((cell) => [cell.h3Index, cell]));
      for (const [i, hex] of hexes.entries()) {
        const { explanation } = priceDetails(engine, hex, asked);
        const cell = byArea.get(hex);
        expect(cell?.scheduledMins).toBe(explanation.scheduledMins);
        expect(cell?.p90Mins).toBe(explanation.p90Mins);
        const legs = side === "A" ? explanation.legs : explanation.pinBLegs!;
        if (legs.length === 0) continue;
        const end = legs[isHomebound(request.trip) ? 0 : legs.length - 1]!;
        const station = isHomebound(request.trip) ? end.fromStop : end.toStop;
        // Time the ride to the real stops, as other calls reject the number.
        const ride = explanation.ridesRequest!.rides.find(
          ({ workplace }) => (workplace ?? "A") === side,
        )!;
        expect(ride.args.slice(6, 8)).toEqual([
          Uint16Array.of(0, 2),
          Uint8Array.of(6, 9),
        ]);
        // Show the walk as the office walk, and not among the legs as well.
        expect(legs).toHaveLength(1);
        expect(explanation).toMatchObject({
          [`pin${side}OfficeStationName`]: station,
          [`pin${side}OfficeWalkMins`]: 6,
        });
        expect(routes.routes[ids[i]!]).toMatchObject({
          officeWalkMins: 6,
          legs: [{ fromStop: legs[0]!.fromStop, toStop: legs[0]!.toStop }],
        });
      }
    }
    expect(workplace_stop).toHaveBeenCalledWith(BigInt(`0x${hexes[1]}`));
    // The engine counts the walk, so keep the time that people chose.
    const times = resolveCommuteTimes(request);
    const chosen = isHomebound(request.trip)
      ? times.eveningDepartMins
      : times.morningArriveMins;
    const searches = router.query_isochrone_with_access.mock.calls;
    expect(searches.some(([stop]) => stop === WORKPLACE)).toBe(true);
    expect(searches.every(([, , time]) => time === chosen)).toBe(true);
  });

  it("uses the nearest stops if the engine cannot place it", () => {
    const { engine, hexes, router } = makeEngine();
    Object.assign(router, { workplace_stop: () => undefined });
    const [lat, lng] = cellToLatLng(hexes[1]!);
    const { pinA } = engine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: { lat, lng, label: "Pin" },
      pinB: null,
      maxCutoffMins: 90,
    });
    expect(pinA).toMatchObject({
      snappedStationName: "Canary Wharf",
      snapWalkMins: 4,
    });
  });
});

describe("high-speed trains", () => {
  it("keep the walk to a dropped pin in the route without them", async () => {
    const { engine, hexes } = makeEngine(await readGoldenTimetable([17, 16]), [
      [],
      [[3, 3]],
    ]);
    // This area is a 4-minute walk from the Canary Wharf stop.
    const [lat, lng] = cellToLatLng(hexes[0]!);
    const { explanation } = priceDetails(engine, hexes[0]!, {
      mode: "p90",
      trip: "morning",
      pinA: kingsCross,
      pinB: { lat, lng, label: "Pin" },
    });
    expect(explanation.normalRoute).toMatchObject({
      pinAOfficeWalkMins: 0,
      pinBOfficeWalkMins: 4,
    });
  });

  it("keep the car in the route without them", async () => {
    const { engine, hexes, drives } = makeEngine(
      await readGoldenTimetable([17, 16]),
      [[], [[3, 3], [3, 3]]],
    );
    engine.addDrives(drives, engine);
    const modes = hexes.slice(0, 2).map((hex) => {
      const request = { ...REQUESTS[0]!, accessMode: "walk,drive" } as const;
      const route = priceDetails(engine, hex, request).explanation.normalRoute!;
      return route.pinAAccessMode;
    });
    expect(modes).toEqual(["walk", "drive"]);
  });

  it.each([
    [canaryWharf, kingsCross, ["drive", "walk"]],
    [kingsCross, canaryWharf, ["walk", "drive"]],
  ])("keep the drive to a workplace that never used them (%#)", async (pinA, pinB, ways) => {
    // Only trips to King's Cross use them, and only Canary Wharf is a drive.
    const { engine, hexes, drives } = makeEngine(
      await readGoldenTimetable([17, 16]),
      [[], [[3, 3]]],
    );
    engine.addDrives(drives, engine);
    const { explanation } = priceDetails(engine, hexes[0]!, {
      ...{ mode: "p90", trip: "morning", accessMode: "walk,drive" },
      ...{ pinA, pinB },
    });
    const route = explanation.normalRoute!;
    expect([route.pinAAccessMode, route.pinBAccessMode]).toEqual(ways);
  });

  it.each([
    ["walk", "drive", 0, false, undefined],
    ["walk", "drive", 3, true, "drive"],
    ["drive", "walk", -3, true, undefined],
    ["drive", "walk", 3, true, "walk"],
    ["cycle", "drive", 0, false, undefined],
    ["cycle", "drive", 3, true, "drive"],
    ["drive", "cycle", -3, true, undefined],
    ["drive", "cycle", 3, true, "cycle"],
  ] as const)("start with a %s, though a %s suits other trains, if they save %i min", async (way, otherWay, saved, stays, compared) => {
    const { engine, hexes, drives, router } = makeEngine(
      await readGoldenTimetable([17, 16]),
      [[], [[saved, saved]]],
    );
    engine.addDrives(drives, engine);
    Object.assign(engine, { hasCycles: true });
    // Mask 1 avoids high-speed trains, and other mixes leave out drives.
    const accessMode = [way, otherWay].includes("cycle") ? "cycle,drive" : "walk,drive";
    const isMix = (code: unknown) => ACCESS_MODES[code as number] === accessMode;
    const wayFor = (mask: unknown, code: unknown) =>
      !isMix(code) ? (way === "drive" ? otherWay : way) : mask === 1 ? otherWay : way;
    // Number areas differently for each mix, as the router does. The engine has
    // already read the walks.
    const order = <T,>(items: T[], code: unknown) =>
      ACCESS_MODES[code as number] === "cycle" ? [...items].reverse() : items;
    router.hex_h3_indices_for_access = (code?: number) =>
      BigUint64Array.from(order(hexes, code), (hex) => BigInt(`0x${hex}`));
    const query = router.query_isochrone_with_access.getMockImplementation()!;
    router.query_isochrone_with_access.mockImplementation((...args) => {
      const { num_hexes, ...times } = query(...args);
      return {
        num_hexes,
        scheduled_mins: order(times.scheduled_mins, args[6]),
        p50_mins: order(times.p50_mins, args[6]),
        p90_mins: order(times.p90_mins, args[6]),
      };
    });
    const explain = router.explain_hex_with_access.getMockImplementation()!;
    router.explain_hex_with_access.mockImplementation((id, ...args) => ({
      ...explain(order([...hexes.keys()], args[6])[id]!, ...args),
      hex_index: BigInt(id),
      access_mode: wayFor(args[3], args[6]),
    }));
    const listRoutes = router.hex_routes_with_access.getMockImplementation()!;
    router.hex_routes_with_access.mockImplementation((...args) => {
      const listed = listRoutes(...args);
      return {
        ...listed,
        hex_routes: order(listed.hex_routes, args[4]),
        hex_ways: hexes.map(() => (wayFor(args[3], args[4]) === "drive" ? 1 : 0)),
      };
    });
    const request = { ...REQUESTS[0]!, accessMode } as const;
    const { explanation } = priceDetails(engine, hexes[0]!, request);
    expect(explanation.accessMode).toBe(way);
    expect(isFast(explanation.legs)).toBe(stays);
    // Give the route without them only if it takes longer.
    expect(explanation.normalRoute?.pinAAccessMode).toBe(compared);
    const { routes, pinA, drives: driven } = engine.areaRoutes(request);
    expect(isFast(routes[pinA[0]!]!.legs)).toBe(stays);
    expect(driven.size > 0).toBe(way === "drive");
  });

  it.each([
    ["scheduled", true],
    ["p50", false],
    ["p90", false],
  ] as const)("skip unused delays in the second search in %s", async (mode, skips) => {
    const { engine, hexes, router } = makeEngine(
      await readGoldenTimetable([17, 16]),
      [[], [[3, 3]]],
    );
    const request = { mode, trip: "morning", pinA: kingsCross, pinB: null } as const;
    engine.areaRoutes(request);
    priceDetails(engine, hexes[0]!, request);
    // Mask 16 allows high-speed trains, and mask 1 avoids them.
    const searches = [
      ...router.query_isochrone_with_access.mock.calls,
      ...router.explain_hex_with_access.mock.calls.map(([, ...args]) => args),
    ].map(([, , , mask, draws]) => [mask, draws === 0]);
    expect(searches).toEqual([
      [16, false],
      [1, skips],
      [16, false],
      [1, skips],
    ]);
  });

  /**
   * Minutes saved in the timetable and on a bad day by the high-speed route
   * from each area to Canary Wharf, then King's Cross. The rest have none.
   */
  const SAVED: Savings = [
    [[3, 3], [3, 0], undefined, undefined, [3, 3]],
    [[0, 0], [3, 0], [0, 3], [3, 3]],
  ];
  const isFast = (legs?: readonly RouteLeg[] | null) =>
    legs?.some((leg) => leg.routeName?.startsWith("Southeastern High Speed "));

  it.each(
    (["scheduled", "p90"] as const).flatMap((mode) =>
      (["morning", "evening"] as const).flatMap((trip) =>
        [
          [kingsCross, null] as const,
          [canaryWharf, kingsCross] as const,
          [kingsCross, canaryWharf] as const,
        ].map(([pinA, pinB]) => ({ mode, trip, pinA, pinB })),
      ),
    ),
  )("are only used where they save time (%#)", async (request) => {
    const { mode, trip, pinA, pinB } = request;
    const { engine, hexes, router } = makeEngine(
      await readGoldenTimetable([17, 16]),
      SAVED,
    );
    const saves = (hex: number, pin: typeof pinA | null) =>
      pin !== null &&
      (SAVED[pin === kingsCross ? 1 : 0][hex]?.[mode === "p90" ? 1 : 0] ?? 0) >
        0;
    const { routes, ...areas } = engine.areaRoutes(request);
    const routeMasks = router.hex_routes_with_access.mock.calls.map(
      ([, , , mask]) => mask,
    );
    const travel = priceAreas(engine, request);
    const avoid = { ...request, includeHighSpeed: false };
    const avoided = priceAreas(engine, avoid);
    for (const [i, hex] of hexes.entries()) {
      const { explanation, travelGbp } = priceDetails(engine, hex, request);
      const { normalRoute, legs, pinBLegs } = explanation;
      const [a, b] = [saves(i, pinA), saves(i, pinB)];
      // Decide for each workplace, and show the same route in both places.
      expect([hex, !!isFast(legs), !!isFast(pinBLegs)]).toEqual([hex, a, b]);
      expect(!!isFast(routes[areas.pinA[i]!]!.legs)).toBe(a);
      if (pinB) expect(!!isFast(routes[areas.pinB![i]!]!.legs)).toBe(b);
      expect(travel.travelGbp[i]).toBe(travelGbp ?? NaN);

      // Say when the timetabled time is by a train that the route avoids.
      const otherRoutes = [
        [pinA, legs] as const,
        [pinB, pinBLegs] as const,
      ].filter(
        ([pin]) =>
          pin &&
          !saves(i, pin) &&
          (SAVED[pin === kingsCross ? 1 : 0][i]?.[0] ?? 0) > 0,
      );
      // A walk all the way isn't there to avoid these trains.
      const avoidsTrain = otherRoutes.some(([, shown]) => shown!.length > 0);
      // Name the workplace only if this isn't true of both.
      const prefix =
        pinB && otherRoutes.length === 1
          ? `For ${otherRoutes[0]![0]!.label}, the`
          : "The";
      expect(
        explanation.reliabilityNotice.includes(
          `${prefix} Scheduled time is by high-speed train`,
        ),
      ).toBe(avoidsTrain);

      const without = priceDetails(engine, hex, avoid);
      expect(without.explanation).not.toHaveProperty("normalRoute");
      expect(avoided.travelGbp[i]).toBe(without.travelGbp ?? NaN);
      if (!a && !b) {
        // Cost the same as when avoiding these trains, with nothing to compare.
        expect(explanation).not.toHaveProperty("normalRoute");
        expect(travelGbp).toBe(without.travelGbp);
        continue;
      }
      expect(normalRoute).toMatchObject({
        mins: without.explanation[mode === "p90" ? "p90Mins" : "scheduledMins"],
        legs: without.explanation.legs,
      });
      expect(normalRoute!.pinBLegs).toEqual(without.explanation.pinBLegs);
    }
    // Ask for the same kind of trip with and without these trains, skipping
    // the fallback route fetch when every high-speed hex stays faster.
    const window = trip === "morning" ? 1 : 4;
    const expectedMasks = [pinA, ...(pinB ? [pinB] : [])].flatMap((pin) => {
      const hasTie = SAVED[pin === kingsCross ? 1 : 0].some(
        (s) => s !== undefined && s[mode === "p90" ? 1 : 0] === 0,
      );
      return hasTie ? [window * 16, window] : [window * 16];
    });
    expect(routeMasks).toEqual(expectedMasks);
  });

  it("are avoided by way of every station near a workplace", async () => {
    // Save time in the timetable but none on a bad day, so that no area should
    // use them.
    const { engine, hexes, router } = makeEngine(
      await readGoldenTimetable([17, 16]),
      [Array(5).fill([3, 0]), Array(5).fill([3, 0])],
    );
    const [lat, lng] = cellToLatLng(hexes[1]!);
    const pinA = { lat, lng, label: "Pin" };
    const request = { mode: "p90", trip: "morning", pinA, pinB: null } as const;
    const { routes, pinA: indexes } = engine.areaRoutes(request);
    const searched = router.query_isochrone_with_access.mock.calls
      .filter(([, , , mask]) => mask === 1)
      .map(([stop]) => stop);
    expect(new Set(searched).size).toBeGreaterThan(1);
    for (const [i, hex] of hexes.entries()) {
      const { legs } = priceDetails(engine, hex, request).explanation;
      const shown = routes[indexes[i]!]!.legs ?? [];
      expect(shown.map((leg) => leg.toStop)).toEqual(
        legs.map((leg) => leg.toStop),
      );
    }
  });

  it("need a second search only when an area's route uses them", async () => {
    const timetable = await readGoldenTimetable([17, 16]);
    const request = REQUESTS[0]!;
    const countSearches = (
      { engine, router }: ReturnType<typeof makeEngine>,
      includeHighSpeed?: boolean,
    ) => {
      engine.areaRoutes({ ...request, includeHighSpeed });
      return router.query_isochrone_with_access.mock.calls.map(
        ([, , , mask]) => mask,
      );
    };
    expect(countSearches(makeEngine(timetable, SAVED))).toEqual([16, 1]);
    expect(countSearches(makeEngine(timetable, [[], []]))).toEqual([16]);
    expect(countSearches(makeEngine(timetable, SAVED), false)).toEqual([1]);
    expect(countSearches(makeEngine())).toEqual([1]);
  });
});

describe("AREA_TRAVEL", () => {
  it("prices new office days and railcards without routing again", async () => {
    const areaRoutes = vi.spyOn(demoEngine, "areaRoutes");
    try {
      const messages: WorkerResponse[] = [];
      const handle = createRouterWorkerHandler({
        postMessage: (message) => messages.push(message),
        demoEngine,
      });
      const request = REQUESTS[0]!;
      const ask = async (
        requestId: number,
        officeDays: number,
        asked = request,
      ) => {
        await handle({
          type: "AREA_TRAVEL",
          requestId,
          request: asked,
          options: { ...options, officeDays, parkingGbp: 8 },
        });
        const reply = messages.at(-1)!;
        if (reply.type !== "AREA_TRAVEL_RESULT") throw new Error(reply.type);
        expect(reply.requestId).toBe(requestId);
        return Math.max(
          ...reply.areaTravel.travelGbp.filter((gbp) => !Number.isNaN(gbp)),
        );
      };
      const five = await ask(1, 5);
      expect(await ask(2, 1)).toBeLessThan(five);
      expect(areaRoutes).toHaveBeenCalledTimes(1);
      await ask(3, 1, { ...request, trip: "evening" });
      expect(areaRoutes).toHaveBeenCalledTimes(2);
      await ask(4, 1, { ...request, trip: "evening", maxChanges: 0 });
      expect(areaRoutes).toHaveBeenCalledTimes(3);
    } finally {
      areaRoutes.mockRestore();
    }
  });

  it("routes again once buses load, instead of keeping rail-only routes", async () => {
    const rail = makeEngine();
    const bus = makeEngine();
    const { messages, ask, finishBuses } = await startWorker(rail, bus);
    const railLookups = rail.router.hex_routes_with_access;
    const busLookups = bus.router.hex_routes_with_access;
    for (const requestId of [2, 3]) {
      expect(await ask(requestId)).toMatchObject({
        type: "AREA_TRAVEL_RESULT",
        requestId,
      });
    }
    expect(railLookups).toHaveBeenCalledTimes(1);
    expect(busLookups).not.toHaveBeenCalled();

    finishBuses();
    await vi.waitFor(() =>
      expect(messages.at(-1)).toEqual({ type: "BUSES_READY", available: true }),
    );
    expect(await ask(4)).toMatchObject({
      type: "AREA_TRAVEL_RESULT",
      requestId: 4,
    });
    expect(railLookups).toHaveBeenCalledTimes(1);
    expect(busLookups).toHaveBeenCalledTimes(1);
  });

  it("answers a click between its searches, and stops once replaced", async () => {
    const rail = makeEngine();
    const { messages, ask } = await startWorker(rail);
    messages.length = 0;
    const lookups = rail.router.hex_routes_with_access;
    const old = ask(2);
    // It pauses after finding the map's times, before the slow part.
    expect(lookups).not.toHaveBeenCalled();
    const next = ask(3);
    await Promise.all([old, next]);
    expect(messages.map((message) => "requestId" in message && message.requestId))
      .toEqual([3]);
    expect(lookups).toHaveBeenCalledTimes(1);
  });

  it("stops for a new walking speed, which changes the walks it uses", async () => {
    const { handle, messages, ask } = await startWorker(makeEngine());
    messages.length = 0;
    const old = ask(2);
    await handle({ type: "SET_WALK_SPEED", walkSpeed: "slower" });
    // The engine only changes once something asks for it.
    await handle({
      type: "COMPUTE_ISOCHRONE",
      payload: { ...REQUESTS[0]!, requestId: 3, maxCutoffMins: 60 },
    });
    await old;
    expect(messages.map(({ type }) => type)).toEqual(["ISOCHRONE_RESULT"]);
  });

  it("answers with an error when the cached engine is too old to list routes", async () => {
    const old = makeEngine();
    Reflect.deleteProperty(old.router, "hex_routes_with_access");
    const { ask } = await startWorker(old);
    for (const requestId of [2, 3]) {
      expect(await ask(requestId)).toEqual({
        type: "ERROR",
        requestId,
        message: "This version of the engine cannot list routes.",
      });
    }
  });

  it("answers with an error when the engine has no area routes", async () => {
    const messages: WorkerResponse[] = [];
    const handle = createRouterWorkerHandler({
      postMessage: (message) => messages.push(message),
      demoEngine: Object.assign(Object.create(demoEngine) as LondonDemoEngine, {
        areaRoutes: undefined,
      }),
    });
    for (const requestId of [1, 2]) {
      await handle({
        type: "AREA_TRAVEL",
        requestId,
        request: REQUESTS[0]!,
        options: { ...options, parkingGbp: 8 },
      });
      expect(messages.at(-1)).toEqual({
        type: "ERROR",
        requestId,
        message: "Area routes unavailable.",
      });
    }
  });
});

describe("getAreaTotals", () => {
  const h3Indexes = ["all", "noRent", "noTax", "noTravel", "walk"];
  const cells = h3Indexes.map(
    (h3Index) =>
      ({
        h3Index,
        medianRentGbp: h3Index === "noRent" ? 0 : 1500,
        medianRent1BedGbp: h3Index === "noRent" ? 0 : 1200,
      }) as HexCommuteCell,
  );
  const travel: AreaTravel = {
    h3Indexes,
    travelGbp: Float64Array.of(156.25, 100, 100, NaN, 0),
    upTo: new Set(),
  };
  const figures: AreaFigures = {
    h3Indexes: [...h3Indexes].reverse(),
    schoolWalkMins: {},
    councilTaxBandDGbp: Uint16Array.of(1200, 1200, 0, 1200, 1200),
  };

  it("adds up the parts, and leaves out areas where one is not known", () => {
    expect([...getAreaTotals(cells, travel, figures, "all")]).toEqual([
      ["all", 1756],
      ["walk", 1600],
    ]);
    expect(getAreaTotals(cells, travel, figures, "1bed").get("all")).toBe(1456);
    const { councilTaxBandDGbp: _, ...noTax } = figures;
    expect(getAreaTotals(cells, travel, noTax, "all").size).toBe(0);
  });

  it("uses the walk to work when it decides between peak and off-peak", () => {
    const legs: readonly RouteLeg[] = [
      {
        routeName: "Victoria line",
        mode: "tube",
        fromStop: "Brixton",
        toStop: "Victoria",
        viaStops: ["Stockwell"],
        durationMins: 7,
        cancelRatePct: 1,
        p90DelayMins: 2,
      },
    ];
    const prices = [0, 20].map(
      (officeWalkMins) =>
        getAreaTravel(
          {
            h3Indexes: ["a"],
            routes: [{ legs, officeWalkMins }],
            pinA: Uint32Array.of(0),
            pinB: null,
            drives: new Set(),
          },
          {
            officeDays: 1,
            railcard: "none",
            homebound: false,
            times: resolveCommuteTimes({ morningArriveMins: 9 * 60 + 45 }),
          },
        ).travelGbp[0]!,
    );
    expect(prices[0]).toBeLessThan(prices[1]!);
  });

  it("marks an area when either commute may cost less", () => {
    const trip = (fromStop: string, toStop: string) => ({
      legs: [
        {
          mode: "national_rail" as const,
          routeName: "Thameslink to Somewhere",
          fromStop,
          toStop,
          viaStops: [],
          durationMins: 20,
          cancelRatePct: 1,
          p90DelayMins: 2,
        },
      ],
      officeWalkMins: 0,
    });
    const { upTo } = getAreaTravel(
      {
        h3Indexes: ["neither", "a", "b"],
        routes: [
          trip("Elephant & Castle", "Blackfriars"),
          trip("St Albans City", "Blackfriars"),
        ],
        pinA: Uint32Array.of(0, 1, 0),
        pinB: Uint32Array.of(0, 0, 1),
        drives: new Set(),
      },
      { officeDays: 5, railcard: "none", homebound: false },
    );
    expect([...upTo]).toEqual(["a", "b"]);
  });
});

/** Start a worker on a mock engine, with one for buses that loads later. */
async function startWorker(
  rail: ReturnType<typeof makeEngine>,
  bus?: ReturnType<typeof makeEngine>,
) {
  const messages: WorkerResponse[] = [];
  let finishBuses = () => {};
  const handle = createRouterWorkerHandler({
    postMessage: (message) => messages.push(message),
    loadSnapshots: async () => ({
      ...rail.bundle,
      manifest: {
        schemaVersion: 1,
        snapshotId: "test",
        builtAtUtc: "2026-12-29T00:00:00Z",
        modes: ["Tube"],
        coverageNote: "Test",
        stations: 2,
        hexes: rail.hexes.length,
        delayProfiles: 1,
        hasBuses: Boolean(bus),
      },
    }),
    loadBusSnapshots: () =>
      new Promise((resolve) => {
        finishBuses = () => resolve(bus!.bundle);
      }),
    importWasm: async () => ({
      default: async () => undefined,
      WasmRouter: {
        from_snapshots: vi
          .fn()
          .mockReturnValueOnce(rail.router)
          .mockReturnValueOnce(bus?.router),
      },
    }),
  });
  await handle({
    type: "INIT",
    requestId: 1,
    config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
  });
  expect(messages).toMatchObject([{ type: "INIT_READY", engineSource: "wasm" }]);
  const ask = async (requestId: number) => {
    await handle({
      type: "AREA_TRAVEL",
      requestId,
      request: { ...REQUESTS[0]!, includeBuses: true },
      options: { ...options, parkingGbp: 8 },
    });
    return messages.at(-1);
  };
  return { handle, messages, ask, finishBuses: () => finishBuses() };
}

/** Minutes saved by workplace stop, then area: timetabled and on a bad day. */
type Savings = readonly [
  readonly (readonly [number, number] | undefined)[],
  readonly (readonly [number, number] | undefined)[],
];

/**
 * Build an engine whose routes differ by area, station and direction. Searches
 * that allow high-speed trains use one wherever `saved` has an entry.
 */
function makeEngine(timetableBytes?: Uint8Array, saved?: Savings) {
  const savingOf = (hex: number, stop: number, mask: number) =>
    mask >= 16 ? saved?.[stop]?.[hex] : undefined;
  const HIGH_SPEED = 3;
  const hexes = [
    "89194ad1683ffff",
    "89194ad329bffff",
    "89194ad3283ffff",
    "89195da6807ffff",
    "89194e699c3ffff",
    "89194ad14d3ffff",
  ];
  const rides = [
    ["Tube", "Brixton", "King's Cross St. Pancras"],
    ["Tube", "Morden", "Bank"],
    ["Bus", "Hackney", "Bank"],
    ["NationalRail", "Stratford International", "King's Cross St. Pancras"],
  ] as const;
  // Leave the last area without a route, and share routes between others.
  const NONE = 65535;
  const routeOf = (hex: number, stop: number, direction: number, mask: number) =>
    hex === hexes.length - 1
      ? NONE
      : savingOf(hex, stop, mask)
        ? HIGH_SPEED
        : (hex + stop + direction) % HIGH_SPEED;
  const legsOf = (route: number) => {
    const [mode, from, to] = rides[route]!;
    return [
      {
        kind: "Transit" as const,
        route_name:
          route === HIGH_SPEED ? "Southeastern High Speed to Kent" : "Ride",
        mode,
        from_stop_name: from as string,
        to_stop_name: to as string,
        duration_mins: 10 + route,
        departure_mins: 500,
        p_cancel_bps: 30,
        p90_delay_s: 120,
      },
    ];
  };
  // Vary times by direction, so that each trip can pick a different stop.
  const minsOf = (hex: number, stop: number, direction: number) =>
    hex === hexes.length - 1
      ? NONE
      : 25 + ((hex * 7 + (stop ^ direction) * 5) % 11);
  const timesOf = (
    hex: number,
    stop: number,
    direction: number,
    mask: number,
  ) => {
    const mins = minsOf(hex, stop, direction);
    const [scheduled, badDay] = savingOf(hex, stop, mask) ?? [0, 0];
    return {
      scheduled_mins: mins - scheduled,
      p50_mins: mins - scheduled,
      p90_mins: mins - badDay,
    };
  };
  const isDriven = (hex: number, stop: number) => (hex + stop) % 2 === 0;
  const router = {
    num_stops: () => 3,
    num_hexes: () => hexes.length,
    stop_name: (id: number) =>
      ["Canary Wharf", "King's Cross St. Pancras", "Bank (Bus)"][id],
    load_walks: () => {},
    load_cycles: () => {},
    load_drives: () => {},
    has_cycles: () => false,
    hex_h3_indices_for_access: () =>
      BigUint64Array.from(hexes, (hex) => BigInt(`0x${hex}`)),
    query_isochrone_with_access: vi.fn(
      (
        stop: number,
        direction: number,
        _time: number,
        mask: number,
        ..._rest: unknown[]
      ) => {
        const times = hexes.map((_, hex) => timesOf(hex, stop, direction, mask));
        return {
          num_hexes: hexes.length,
          scheduled_mins: times.map((time) => time.scheduled_mins),
          p50_mins: times.map((time) => time.p50_mins),
          p90_mins: times.map((time) => time.p90_mins),
        };
      },
    ),
    explain_hex_with_access: vi.fn(
      (
        hex: number,
        stop: number,
        direction: number,
        _time: number,
        mask: number,
        ...rest: unknown[]
      ) => {
        const route = routeOf(hex, stop, direction, mask);
        return {
          hex_index: BigInt(hex),
          h3_index: BigInt(`0x${hexes[hex]!}`),
          ...(route === NONE
            ? {}
            : { best_station_name: "Home", walk_mins: 5 }),
          access_mode: rest[2] === 3 && isDriven(hex, stop) ? "drive" : "walk",
          ...timesOf(hex, stop, direction, mask),
          legs: route === NONE ? [] : legsOf(route),
        };
      },
    ),
    hex_routes_with_access: vi.fn(
      (
        stop: number,
        direction: number,
        _time: number,
        mask: number,
        ..._rest: unknown[]
      ) => ({
        hex_routes: hexes.map((_, hex) => routeOf(hex, stop, direction, mask)),
        hex_ways: hexes.map((_, hex) => (isDriven(hex, stop) ? 1 : 0)),
        routes: rides.map((_, route) => legsOf(route)),
      }),
    ),
  };
  const none = new Uint16Array(0);
  const bundle = {
    timetableBytes,
    timetable: { numStops: 3 },
    walksBytes: new Uint8Array(64),
    delays: { numProfiles: 1 },
    walks: {
      header: { numHexes: hexes.length, numStations: 3, numEdges: 4 },
      hexH3Indices: hexes,
      stationEdgeOffsets: Uint32Array.of(0, 2, 3, 4),
      edgeHexIds: Uint16Array.of(0, 1, 1, 1),
      edgeWalkMins: Uint8Array.of(4, 4, 7, 2),
    },
    rents: {
      header: { numHexes: 0 },
      hexH3Indices: [],
      medianRentGbp: none,
      medianRent1BedGbp: none,
      medianRent2BedGbp: none,
      medianRent3BedGbp: none,
      medianPriceKGbp: none,
      priceSalesCount: none,
      lastSoldDays: none,
    },
  } as unknown as RemoteSnapshotBundle;
  const engine = new WasmEngine(
    {
      default: async () => undefined,
      WasmRouter: { from_snapshots: () => router },
    } as unknown as ConstructorParameters<typeof WasmEngine>[0],
    bundle,
  );
  // Stand in for the stops that the timetable file would list.
  const passedStops = vi
    .spyOn(
      engine as unknown as {
        describePassedStops: (leg: unknown, mask: number) => object;
      },
      "describePassedStops",
    )
    .mockReturnValue({ viaStops: [] });
  const drives = { bytes: new Uint8Array(), snapshot: bundle.walks };
  return { engine, hexes, router, bundle, passedStops, drives };
}
