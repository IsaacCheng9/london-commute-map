import { cellToLatLng } from "h3-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildLocalPlaces, matchLocalPlaces } from "../src/ui/search/places";
import { buildTopAreasShortlist } from "../src/ui/topAreas/ranking";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import {
  parseH3WalksBinary,
  type RemoteSnapshotBundle,
} from "../src/worker/snapshotClient";
import { getOfficeHub, hubToPinInput } from "../src/worker/types";
import { WasmEngine } from "../src/worker/wasmEngine";
import {
  buildLcmw,
  cleanupRouterWorkerHarness,
  farringdonHex,
  first,
  kingsCrossPin,
  makeMockBundle,
  risk,
  second,
  walkAlternativeHex,
} from "./routerWorkerHarness";

describe("routerWorker nearest-station metadata and canonical entrances", () => {
  afterEach(cleanupRouterWorkerHarness);

  it("populates nearest station metadata in WasmEngine.computeIsochrone for buildTopAreasShortlist", () => {
    const base = makeMockBundle();
    const unmappedHex = "89194ad328bffff";
    // 5 hexes, 3 stations:
    // - Stop 0 ("Barking"): hex 0 (walk 6), hex 1 (walk 3) -> deduped to 1 entry.
    // - Stop 1 ("King's Cross St. Pancras"): hex 2 (walk 5).
    // - Stop 2 ("   ", blank name): hex 3 (walk 2) -> metadata omitted.
    // - hex 4 (unmappedHex): no station edges -> metadata omitted.
    const bundle: RemoteSnapshotBundle = {
      ...base,
      timetable: { ...base.timetable, numStops: 3 },
      walks: {
        header: {
          ...base.walks.header,
          numHexes: 5,
          numStations: 3,
          numEdges: 4,
        },
        hexH3Indices: [
          first,
          second,
          farringdonHex,
          walkAlternativeHex,
          unmappedHex,
        ],
        stationEdgeOffsets: new Uint32Array([0, 2, 3, 4]),
        edgeHexIds: new Uint16Array([0, 1, 2, 3]),
        edgeWalkMins: new Uint8Array([6, 3, 5, 2]),
      },
      rents: {
        header: { magic: "LCMR", version: 2, flags: 0, numHexes: 4 },
        hexH3Indices: [first, second, farringdonHex, walkAlternativeHex],
        medianRentGbp: new Uint16Array([1800, 1750, 2400, 1300]),
        medianRent1BedGbp: new Uint16Array([1500, 1400, 1950, 1100]),
        medianRent2BedGbp: new Uint16Array([2000, 1900, 2600, 1500]),
        medianRent3BedGbp: new Uint16Array([2500, 2400, 3200, 1900]),
        medianPriceKGbp: new Uint16Array([380, 360, 620, 300]),
        priceSalesCount: new Uint16Array([0, 0, 0, 0]),
        lastSoldDays: new Uint16Array([0, 0, 0, 0]),
      },
    };

    const stopNames = ["Barking", "King's Cross St. Pancras", "   "];
    const times = {
      num_hexes: 5,
      scheduled_mins: [32, 28, 12, 18, 22],
      p50_mins: [36, 31, 15, 20, 24],
      p90_mins: [42, 38, 20, 25, 29],
    };
    const router = {
      num_stops: () => 3,
      num_hexes: () => 5,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from(
          bundle.walks.hexH3Indices.map((h) => BigInt(`0x${h}`)),
        ),
      ),
      query_isochrone_with_access: vi.fn(() => times),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const response = wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
    });

    expect(response.engineSource).toBe("wasm");
    expect(response.cells[0]).toMatchObject({
      h3Index: first,
      nearestStationId: "0",
      nearestStationName: "Barking",
    });
    expect(response.cells[1]).toMatchObject({
      h3Index: second,
      nearestStationId: "0",
      nearestStationName: "Barking",
    });
    expect(response.cells[2]).toMatchObject({
      h3Index: farringdonHex,
      nearestStationId: "1",
      nearestStationName: "King's Cross St. Pancras",
    });
    for (const cell of response.cells) {
      expect(cell.bestStationId).toBeUndefined();
      expect(cell.bestStationName).toBeUndefined();
      expect(cell.walkMins).toBeUndefined();
    }
    // Blank stop name and unmapped hex omit nearest station metadata cleanly.
    expect(response.cells[3]!.nearestStationId).toBeUndefined();
    expect(response.cells[3]!.nearestStationName).toBeUndefined();
    expect(response.cells[4]!.nearestStationId).toBeUndefined();
    expect(response.cells[4]!.nearestStationName).toBeUndefined();

    // Feed real WasmEngine cells directly into buildTopAreasShortlist.
    const shortlist = buildTopAreasShortlist(response.cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
      sortBy: "rent",
    });

    expect(shortlist).toHaveLength(2);
    expect(shortlist[0]).toMatchObject({
      hexId: second,
      stationId: "0",
      stationName: "Barking",
      activeMins: 38,
      rentGbp: 1400,
    });
    expect(shortlist[1]).toMatchObject({
      hexId: farringdonHex,
      stationId: "1",
      stationName: "King's Cross St. Pancras",
      activeMins: 20,
      rentGbp: 1950,
    });
  });

  it("sets only nearestStation metadata when a WASM hex has a slower nearer station than its routed station", () => {
    const base = makeMockBundle();
    // Single hex served by two stations:
    // - Stop 0 ("Slow Local"): 2 min walk (nearest on foot, slower commute)
    // - Stop 1 ("Fast Express"): 7 min walk (farther on foot, faster routed commute)
    // - Stop 2 ("King's Cross St. Pancras"): destination hub
    const bundle: RemoteSnapshotBundle = {
      ...base,
      timetable: { ...base.timetable, numStops: 3 },
      walks: {
        header: {
          ...base.walks.header,
          numHexes: 1,
          numStations: 3,
          numEdges: 2,
        },
        hexH3Indices: [second],
        stationEdgeOffsets: new Uint32Array([0, 1, 2, 2]),
        edgeHexIds: new Uint16Array([0, 0]),
        edgeWalkMins: new Uint8Array([2, 7]),
      },
      rents: {
        header: { magic: "LCMR", version: 2, flags: 0, numHexes: 1 },
        hexH3Indices: [second],
        medianRentGbp: new Uint16Array([1900]),
        medianRent1BedGbp: new Uint16Array([1550]),
        medianRent2BedGbp: new Uint16Array([2100]),
        medianRent3BedGbp: new Uint16Array([2700]),
        medianPriceKGbp: new Uint16Array([450]),
        priceSalesCount: new Uint16Array([0]),
        lastSoldDays: new Uint16Array([0]),
      },
    };

    const stopNames = ["Slow Local", "Fast Express", "King's Cross St. Pancras"];
    const router = {
      num_stops: () => 3,
      num_hexes: () => 1,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 1,
        scheduled_mins: [22],
        p50_mins: [25],
        p90_mins: [30],
      })),
      explain_hex_with_access: vi.fn((hexId: number) => ({
        hex_index: BigInt(hexId),
        h3_index: BigInt("0x" + second),
        best_station_name: "Fast Express",
        walk_mins: 7,
        access_mode: "walk",
        scheduled_mins: 22,
        p50_mins: 25,
        p90_mins: 30,
        dominant_risk: risk("Fast Express is faster despite longer walk"),
        legs: [],
      })),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const response = wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
    });

    const [cell] = response.cells;
    expect(cell).toMatchObject({
      h3Index: second,
      nearestStationId: "0",
      nearestStationName: "Slow Local",
    });
    expect(cell!.bestStationId).toBeUndefined();
    expect(cell!.bestStationName).toBeUndefined();
    expect(cell!.walkMins).toBeUndefined();

    // Inspector still resolves the actual faster routed station.
    const explanation = wasmEngine.explainHex(
      second,
      "p90",
      "morning",
      kingsCrossPin,
      null,
    );
    expect(explanation.bestStationName).toBe("Fast Express");
    expect(explanation.walkMins).toBe(7);

    // Top areas names the cell after the station nearest to it.
    const shortlist = buildTopAreasShortlist(response.cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
    });
    expect(shortlist).toHaveLength(1);
    expect(shortlist[0]).toMatchObject({
      hexId: second,
      stationId: "0",
      stationName: "Slow Local",
      activeMins: 30,
      rentGbp: 1550,
    });
  });

  it("populates nearestStation metadata across walk, cycle, and both modes while respecting maxAccessMins", () => {
    const base = makeMockBundle();
    const cycleOnlyHex = "89194ad1687ffff";

    const walkHexes = [first, second];
    const cycleHexes = [first, cycleOnlyHex, second].sort((a, b) =>
      BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1,
    );
    const firstCycleIdx = cycleHexes.indexOf(first);
    const cycleOnlyIdx = cycleHexes.indexOf(cycleOnlyHex);
    const secondCycleIdx = cycleHexes.indexOf(second);

    // Stations:
    // - 0 ("Barking"):
    //     walk: first (12m), second (6m)
    //     cycle: cycleOnlyHex (8m)
    // - 1 ("Stratford"):
    //     walk: (none)
    //     cycle: first (5m), second (6m)
    // - 2 ("King's Cross St. Pancras"): destination hub
    const cyclesBytes = buildLcmw(
      cycleHexes,
      [0, 1, 3, 3],
      [cycleOnlyIdx, firstCycleIdx, secondCycleIdx],
      [8, 5, 6],
    );

    const bundle: RemoteSnapshotBundle = {
      ...base,
      cyclesBytes,
      cycles: parseH3WalksBinary(cyclesBytes),
      timetable: { ...base.timetable, numStops: 3 },
      walks: {
        header: {
          ...base.walks.header,
          numHexes: 2,
          numStations: 3,
          numEdges: 2,
        },
        hexH3Indices: walkHexes,
        stationEdgeOffsets: new Uint32Array([0, 2, 2, 2]),
        edgeHexIds: new Uint16Array([0, 1]),
        edgeWalkMins: new Uint8Array([12, 6]),
      },
      rents: {
        header: { magic: "LCMR", version: 2, flags: 0, numHexes: 3 },
        hexH3Indices: cycleHexes,
        medianRentGbp: new Uint16Array([1800, 1700, 2100]),
        medianRent1BedGbp: new Uint16Array([1500, 1400, 1800]),
        medianRent2BedGbp: new Uint16Array([2000, 1900, 2300]),
        medianRent3BedGbp: new Uint16Array([2500, 2400, 2800]),
        medianPriceKGbp: new Uint16Array([400, 380, 500]),
        priceSalesCount: new Uint16Array([0, 0, 0]),
        lastSoldDays: new Uint16Array([0, 0, 0]),
      },
    };

    const stopNames = ["Barking", "Stratford", "King's Cross St. Pancras"];
    let loadedCycles = false;
    const router = {
      num_stops: () => 3,
      num_hexes: () => 2,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(() => {
        loadedCycles = true;
      }),
      has_cycles: () => loadedCycles,
      hex_h3_indices_for_access: vi.fn((mode: number) =>
        BigUint64Array.from(
          (mode === 0 ? walkHexes : cycleHexes).map((h) => BigInt(`0x${h}`)),
        ),
      ),
      query_isochrone_with_access: vi.fn(
        (
          _stop: number,
          _dir: number,
          _time: number,
          _mask: number,
          _draws: number,
          _seed: bigint,
          mode: number,
        ) => {
          const n = mode === 0 ? walkHexes.length : cycleHexes.length;
          return {
            num_hexes: n,
            scheduled_mins: Array(n).fill(20),
            p50_mins: Array(n).fill(22),
            p90_mins: Array(n).fill(26),
          };
        },
      ),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    // 1. Walk mode with maxAccessMins=10 excludes first (walk 12m) and keeps second (walk 6m).
    const walkResp = wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "walk",
      maxAccessMins: 10,
    });
    const walkByH3 = new Map(walkResp.cells.map((c) => [c.h3Index, c]));
    expect(walkByH3.get(first)?.nearestStationName).toBeUndefined();
    expect(walkByH3.get(second)?.nearestStationName).toBe("Barking");

    // 2. Cycle mode with maxAccessMins=7 keeps first (5m Stratford) and second (6m Stratford),
    //    and excludes cycleOnlyHex (8m Barking).
    const cycleResp = wasmEngine.computeIsochrone({
      requestId: 2,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "cycle",
      maxAccessMins: 7,
    });
    const cycleByH3 = new Map(cycleResp.cells.map((c) => [c.h3Index, c]));
    expect(cycleByH3.get(first)?.nearestStationName).toBe("Stratford");
    expect(cycleByH3.get(second)?.nearestStationName).toBe("Stratford");
    expect(cycleByH3.get(cycleOnlyHex)?.nearestStationName).toBeUndefined();

    // 3. Both mode with maxAccessMins=10:
    //    - first: walk 12m (>10 excluded), cycle 5m -> Stratford
    //    - cycleOnlyHex: cycle 8m -> Barking
    //    - second: walk 6m vs cycle 6m -> walk wins tie -> Barking
    const bothResp = wasmEngine.computeIsochrone({
      requestId: 3,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "walk,cycle",
      maxAccessMins: 10,
    });
    const bothByH3 = new Map(bothResp.cells.map((c) => [c.h3Index, c]));
    expect(bothByH3.get(first)?.nearestStationName).toBe("Stratford");
    expect(bothByH3.get(cycleOnlyHex)?.nearestStationName).toBe("Barking");
    expect(bothByH3.get(second)?.nearestStationName).toBe("Barking");

    const shortlist = buildTopAreasShortlist(bothResp.cells, {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: null,
      rentBedrooms: "1bed",
    });
    expect(shortlist.map((item) => item.stationName).sort()).toEqual([
      "Barking",
      "Stratford",
    ]);
  });

  it("emits nearestStationMins on WASM cells so buildLocalPlaces picks the closer station hex invariantly across workplaces", () => {
    const base = makeMockBundle();
    // Station 0 ("Angel") reaches hex 0 in 2 mins and hex 1 in 9 mins.
    const bundle: RemoteSnapshotBundle = {
      ...base,
      walks: {
        ...base.walks,
        header: {
          ...base.walks.header,
          numHexes: 2,
          numStations: 2,
          numEdges: 3,
        },
        hexH3Indices: [first, second],
        stationEdgeOffsets: new Uint32Array([0, 2, 3]),
        edgeHexIds: new Uint16Array([0, 1, 1]),
        edgeWalkMins: new Uint8Array([2, 9, 12]),
      },
    };

    // Workplace A gives the closer station hex (first) a LONGER commute than
    // the farther hex (second); Workplace B reverses the commute durations.
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) => ["Angel", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn((stop: number) =>
        stop === 1
          ? {
              num_hexes: 2,
              scheduled_mins: [35, 18],
              p50_mins: [38, 20],
              p90_mins: [42, 24],
            }
          : {
              num_hexes: 2,
              scheduled_mins: [12, 30],
              p50_mins: [14, 32],
              p90_mins: [18, 36],
            },
      ),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const responseA = wasmEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
    });
    expect(responseA.cells[0]).toMatchObject({
      h3Index: first,
      nearestStationId: "0",
      nearestStationName: "Angel",
      nearestStationMins: 2,
    });
    expect(responseA.cells[1]).toMatchObject({
      h3Index: second,
      nearestStationId: "0",
      nearestStationName: "Angel",
      nearestStationMins: 9,
    });

    const [angelLat, angelLng] = cellToLatLng(first);
    const responseB = wasmEngine.computeIsochrone({
      requestId: 2,
      mode: "p90",
      trip: "morning",
      pinA: { label: "Angel Office", lat: angelLat, lng: angelLng },
      pinB: null,
      maxCutoffMins: 60,
    });

    const fromA = matchLocalPlaces(
      "Angel",
      buildLocalPlaces(responseA.cells),
    ).places;
    const fromB = matchLocalPlaces(
      "Angel",
      buildLocalPlaces(responseB.cells),
    ).places;
    expect(fromA[0]).toMatchObject({
      id: "station:0",
      label: "Angel",
      lat: angelLat,
      lng: angelLng,
    });
    expect(fromB[0]).toEqual(fromA[0]);
  });

  it("preserves co-located rail stations that share a 0-min entrance hex across walk, cycle, and both", () => {
    const base = makeMockBundle();
    // Station 0 ("Euston") has walk times [0, 2] and cycle times [0, 1] on [first, second].
    // Station 1 ("Euston Square") has walk times [0, 3] and cycle times [0, 2] on [first, second].
    // Station 0 wins nearestRailWalk and nearestCycle on both hexes, so Station 1 must be
    // preserved via coLocatedStations on hex 0 across all access modes.
    const cyclesBytes = buildLcmw([first, second], [0, 2, 4], [0, 1, 0, 1], [0, 1, 0, 2]);
    const cycles = parseH3WalksBinary(cyclesBytes);
    const bundle: RemoteSnapshotBundle = {
      ...base,
      timetable: { ...base.timetable, numStops: 3 },
      walks: {
        ...base.walks,
        header: {
          ...base.walks.header,
          numHexes: 2,
          numStations: 2,
          numEdges: 4,
        },
        hexH3Indices: [first, second],
        stationEdgeOffsets: new Uint32Array([0, 2, 4]),
        edgeHexIds: new Uint16Array([0, 1, 0, 1]),
        edgeWalkMins: new Uint8Array([0, 2, 0, 3]),
      },
      cyclesBytes,
      cycles,
    };

    const stopNames = ["Euston", "Euston Square", "King's Cross St. Pancras"];
    const router = {
      num_stops: () => 3,
      num_hexes: () => 2,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => true,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 2,
        scheduled_mins: [15, 20],
        p50_mins: [17, 22],
        p90_mins: [21, 26],
      })),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const [firstLat, firstLng] = cellToLatLng(first);
    for (const accessMode of ["walk", "cycle", "walk,cycle"] as const) {
      const response = wasmEngine.computeIsochrone({
        requestId: 1,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
        accessMode,
      });

      expect(response.cells[0]).toMatchObject({
        h3Index: first,
        nearestStationId: "0",
        nearestStationName: "Euston",
        nearestStationMins: 0,
        coLocatedStations: [
          { id: "0", name: "Euston", mins: 0 },
          { id: "1", name: "Euston Square", mins: 0 },
        ],
      });
      expect(response.cells[1]?.coLocatedStations).toBeUndefined();

      const localPlaces = buildLocalPlaces(response.cells);
      const euston = matchLocalPlaces("Euston", localPlaces).places;
      const eustonSquare = matchLocalPlaces("Euston Square", localPlaces).places;

      expect(euston.find((place) => place.id === "station:0")).toEqual({
        id: "station:0",
        label: "Euston",
        subtitle: "Station",
        lat: firstLat,
        lng: firstLng,
        source: "station",
      });
      expect(eustonSquare[0]).toEqual({
        id: "station:1",
        label: "Euston Square",
        subtitle: "Station",
        lat: firstLat,
        lng: firstLng,
        source: "station",
      });
    }
  });

  it("places a rail station in the area the snapshot gives, even when a neighbour is closer", () => {
    const base = makeMockBundle();
    const [lat, lng] = cellToLatLng(first);
    const place = (stationAreas?: string[], walkMins = [3, 15]) => {
      const router = {
        num_stops: () => 1,
        num_hexes: () => 2,
        stop_name: () => "Whyteleafe",
        load_walks: vi.fn(),
        load_cycles: vi.fn(),
        has_cycles: () => false,
        hex_h3_indices_for_access: () =>
          BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
        query_isochrone_with_access: () => ({
          num_hexes: 2,
          scheduled_mins: [20, 24],
          p50_mins: [22, 26],
          p90_mins: [26, 30],
        }),
        explain_hex_with_access: vi.fn(),
      };
      const engine = new WasmEngine(
        {
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router },
        },
        {
          ...base,
          manifest: {
            schemaVersion: 1,
            snapshotId: "2026-12-30",
            builtAtUtc: "2026-12-30T00:00:00Z",
            modes: ["National Rail"],
            coverageNote: "Test",
            stations: 1,
            hexes: 2,
            delayProfiles: 0,
            ...(stationAreas ? { stationAreas } : {}),
          },
          walks: {
            header: { ...base.walks.header, numHexes: 2, numStations: 1, numEdges: 2 },
            hexH3Indices: [first, second],
            stationEdgeOffsets: new Uint32Array([0, 2]),
            edgeHexIds: new Uint16Array([0, 1]),
            edgeWalkMins: new Uint8Array(walkMins),
          },
        },
      );
      const { cells } = engine.computeIsochrone({
        requestId: 1,
        mode: "p90",
        trip: "morning",
        pinA: { lat, lng, label: "Workplace" },
        pinB: null,
        maxCutoffMins: 60,
      });
      expect(cells.map((cell) => cell.nearestStationMins)).toEqual(walkMins);
      return cells.map((cell) => cell.coLocatedStations);
    };
    const station = (mins: number) => [{ id: "0", name: "Whyteleafe", mins }];

    expect(place([second])).toEqual([undefined, station(15)]);
    expect(place([first], [15, 3])).toEqual([station(15), undefined]);
    // Use the shortest walk for an older snapshot, or an area out of reach.
    expect(place()).toEqual([station(3), undefined]);
    expect(place(["89194e699d7ffff"])).toEqual([station(3), undefined]);
    expect(place([])).toEqual([station(3), undefined]);
  });

  it("times a pin through every station in its area, not only the closest", () => {
    const base = makeMockBundle();
    const [lat, lng] = cellToLatLng(second);
    const trainMins = [30, 10];
    const leg = (to: string, mins: number, kind = "Transit") => ({
      kind,
      from_stop_name: "Home",
      to_stop_name: to,
      duration_mins: mins,
      p_cancel_bps: 0,
      p90_delay_s: 0,
    });
    const legs = [
      [leg("Embankment", 5), leg("Embankment Pier", 4, "Transfer")],
      [leg("Embankment", 5)],
    ];
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (stop: number) => ["Embankment Pier", "Embankment"][stop],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: () =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      query_isochrone_with_access: (stop: number) => ({
        num_hexes: 2,
        scheduled_mins: [trainMins[stop]!, 0],
        p50_mins: [trainMins[stop]!, 0],
        p90_mins: [trainMins[stop]!, 0],
      }),
      explain_hex_with_access: (hex: number, stop: number) => ({
        hex_index: BigInt(hex),
        h3_index: BigInt(`0x${first}`),
        best_station_name: "Home",
        walk_mins: 5,
        scheduled_mins: trainMins[stop]!,
        p50_mins: trainMins[stop]!,
        p90_mins: trainMins[stop]!,
        legs: legs[stop],
      }),
      hex_routes_with_access: (stop: number) => ({
        hex_routes: Uint32Array.of(0, 0),
        routes: [legs[stop]],
      }),
    };
    const engine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      } as unknown as ConstructorParameters<typeof WasmEngine>[0],
      {
        ...base,
        walks: {
          header: { ...base.walks.header, numHexes: 2, numStations: 2, numEdges: 2 },
          hexH3Indices: [first, second],
          stationEdgeOffsets: new Uint32Array([0, 1, 2]),
          edgeHexIds: new Uint16Array([1, 1]),
          edgeWalkMins: new Uint8Array([3, 4]),
        },
      },
    );
    const request = {
      requestId: 1,
      mode: "scheduled",
      trip: "morning",
      pinA: { lat, lng, label: "Workplace" },
      pinB: null,
      maxCutoffMins: 60,
    } as const;
    const { cells, pinA } = engine.computeIsochrone(request);

    expect(pinA.snappedStationName).toBe("Embankment Pier");
    expect(cells[0]?.scheduledMins).toBe(14);

    // On equal times, don't walk on from Embankment to the closer pier.
    trainMins[0] = 11;
    const { pinAOfficeStationName, legs: shown } = engine.explainHex(
      first,
      "scheduled",
      "morning",
      request.pinA,
      null,
    );
    expect(pinAOfficeStationName).toBe("Embankment");
    expect(shown).toHaveLength(1);
    // Arrive at another time, so that the new train times are looked up.
    const { routes, pinA: routeIds } = engine.areaRoutes({
      ...request,
      morningArriveMins: 525,
    });
    expect(routes[routeIds[0]!]?.legs).toHaveLength(1);
  });

  it("resolves a rail station with tied 0-min walk hexes to its canonical 0-min cycle hex across walk, cycle, and both", () => {
    const base = makeMockBundle();
    // Station 0 ("Brixton") has walk [0, 0] and cycle [2, 0] across [first, second].
    // Even though first < second lexicographically, minimising (walkMins, cycleMins, h3Index)
    // chooses hex 1 (second) as the single canonical entrance hex across walk, cycle, and both.
    const cyclesBytes = buildLcmw([first, second], [0, 2], [0, 1], [2, 0]);
    const cycles = parseH3WalksBinary(cyclesBytes);
    const bundle: RemoteSnapshotBundle = {
      ...base,
      timetable: { ...base.timetable, numStops: 2 },
      walks: {
        ...base.walks,
        header: {
          ...base.walks.header,
          numHexes: 2,
          numStations: 1,
          numEdges: 2,
        },
        hexH3Indices: [first, second],
        stationEdgeOffsets: new Uint32Array([0, 2]),
        edgeHexIds: new Uint16Array([0, 1]),
        edgeWalkMins: new Uint8Array([0, 0]),
      },
      cyclesBytes,
      cycles,
    };

    const stopNames = ["Brixton", "King's Cross St. Pancras"];
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => true,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 2,
        scheduled_mins: [20, 24],
        p50_mins: [22, 26],
        p90_mins: [26, 30],
      })),
      explain_hex_with_access: vi.fn(),
    };

    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const [secondLat, secondLng] = cellToLatLng(second);
    for (const accessMode of ["walk", "cycle", "walk,cycle"] as const) {
      const response = wasmEngine.computeIsochrone({
        requestId: 1,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
        accessMode,
      });

      expect(response.cells[0]?.coLocatedStations).toBeUndefined();
      expect(response.cells[1]?.coLocatedStations).toEqual([
        { id: "0", name: "Brixton", mins: 0 },
      ]);

      const matches = matchLocalPlaces(
        "Brixton",
        buildLocalPlaces(response.cells),
      ).places;
      expect(matches[0]).toEqual({
        id: "station:0",
        label: "Brixton",
        subtitle: "Station",
        lat: secondLat,
        lng: secondLng,
        source: "station",
      });
    }
  });

  it("emits nearestStation metadata on all LondonDemoEngine cells across walk, cycle, both, and dual-workplace modes", () => {
    const demoEngine = new LondonDemoEngine();
    const bondStreetHex = demoEngine.getStationHex("bond_street");
    const londonBridgeHex = demoEngine.getStationHex("london_bridge");
    expect(bondStreetHex).not.toBeNull();
    expect(londonBridgeHex).not.toBeNull();

    // Bond Street must remain searchable with King's Cross office (walk, P90)
    // even when routed commutes prefer nearby Oxford Circus.
    const kingsCrossWalk = demoEngine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      maxCutoffMins: 60,
      accessMode: "walk",
    });
    const bondStreetCell = kingsCrossWalk.cells.find(
      (cell) => cell.h3Index === bondStreetHex,
    );
    expect(bondStreetCell).toMatchObject({
      h3Index: bondStreetHex,
      nearestStationId: "bond_street",
      nearestStationName: "Bond Street",
    });
    expect(bondStreetCell?.nearestStationMins).toBeLessThanOrEqual(2);

    const [bondLat, bondLng] = cellToLatLng(bondStreetHex!);
    const bondMatches = matchLocalPlaces(
      "Bond Street",
      buildLocalPlaces(kingsCrossWalk.cells),
    ).places;
    expect(bondMatches[0]).toEqual({
      id: "station:bond_street",
      label: "Bond Street",
      subtitle: "Station",
      lat: bondLat,
      lng: bondLng,
      source: "station",
    });

    // London Bridge resolves to the exact same station hex whether the
    // workplace is London Bridge (direct walk) or Whitechapel (routed), across
    // both "walk,cycle" and "cycle" access modes.
    const [lbLat, lbLng] = cellToLatLng(londonBridgeHex!);
    const expectedLondonBridge = {
      id: "station:london_bridge",
      label: "London Bridge",
      subtitle: "Station",
      lat: lbLat,
      lng: lbLng,
      source: "station",
    };
    const londonBridgeOffice = {
      label: "London Bridge Office",
      lat: 51.5052,
      lng: -0.0864,
    };
    const whitechapelOffice = {
      label: "Whitechapel Office",
      lat: 51.5194,
      lng: -0.0612,
    };

    for (const accessMode of ["walk,cycle", "cycle"] as const) {
      const fromLondonBridge = demoEngine.computeIsochrone({
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: londonBridgeOffice,
        pinB: null,
        maxCutoffMins: 60,
        accessMode,
      });
      const fromWhitechapel = demoEngine.computeIsochrone({
        requestId: 3,
        mode: "p90",
        trip: "morning",
        pinA: whitechapelOffice,
        pinB: null,
        maxCutoffMins: 60,
        accessMode,
      });

      const lbFromLb = matchLocalPlaces(
        "London Bridge",
        buildLocalPlaces(fromLondonBridge.cells),
      ).places;
      const lbFromWc = matchLocalPlaces(
        "London Bridge",
        buildLocalPlaces(fromWhitechapel.cells),
      ).places;
      expect(lbFromLb[0]).toEqual(expectedLondonBridge);
      expect(lbFromWc[0]).toEqual(expectedLondonBridge);
    }

    // Two-workplace (couple) demo cells also emit nearestStationMins on every
    // cell and resolve stations accurately.
    const coupleResponse = demoEngine.computeIsochrone({
      requestId: 4,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: hubToPinInput(getOfficeHub("canary_wharf")),
      maxCutoffMins: 60,
      accessMode: "walk,cycle",
    });
    expect(coupleResponse.cells.length).toBeGreaterThan(500);
    for (const cell of coupleResponse.cells) {
      expect(cell.nearestStationId).toBeTruthy();
      expect(cell.nearestStationName).toBeTruthy();
      expect(cell.nearestStationMins).toEqual(expect.any(Number));
    }
    const couplePlaces = buildLocalPlaces(coupleResponse.cells);
    expect(matchLocalPlaces("Bond Street", couplePlaces).places[0]).toEqual({
      id: "station:bond_street",
      label: "Bond Street",
      subtitle: "Station",
      lat: bondLat,
      lng: bondLng,
      source: "station",
    });
    expect(matchLocalPlaces("London Bridge", couplePlaces).places[0]).toEqual(
      expectedLondonBridge,
    );
  });

  it("resolves Woolwich and every demo station to its exact canonical entrance hex across workplaces and access modes", () => {
    const demoEngine = new LondonDemoEngine();
    const woolwichHex = demoEngine.getStationHex("woolwich");
    expect(woolwichHex).toBe("89194e6d62bffff");
    const [woolwichLat, woolwichLng] = cellToLatLng(woolwichHex!);
    const [wrongNeighborLat, wrongNeighborLng] =
      cellToLatLng("89194e6d293ffff");

    const workplaces = [
      kingsCrossPin,
      hubToPinInput(getOfficeHub("canary_wharf")),
      { label: "Woolwich Office", lat: 51.4916, lng: 0.0718 },
    ];

    for (const pinA of workplaces) {
      for (const accessMode of ["walk", "cycle", "walk,cycle"] as const) {
        const response = demoEngine.computeIsochrone({
          requestId: 1,
          mode: "p90",
          trip: "morning",
          pinA,
          pinB: null,
          maxCutoffMins: 60,
          accessMode,
        });
        const localPlaces = buildLocalPlaces(response.cells);

        const woolwich = matchLocalPlaces("Woolwich", localPlaces).places[0];
        expect(woolwich).toEqual({
          id: "station:woolwich",
          label: "Woolwich",
          subtitle: "Station",
          lat: woolwichLat,
          lng: woolwichLng,
          source: "station",
        });
        expect([woolwich?.lat, woolwich?.lng]).not.toEqual([
          wrongNeighborLat,
          wrongNeighborLng,
        ]);

        // Every demo station indexed by buildLocalPlaces must resolve to its
        // exact getStationHex(id) coordinates, and every canonical station hex
        // must carry nearestStationMins === 0.
        const stationPlaces = localPlaces.filter(
          (place) => place.source === "station",
        );
        expect(stationPlaces.length).toBeGreaterThan(50);
        const byH3 = new Map(
          response.cells.map((cell) => [cell.h3Index, cell]),
        );
        for (const place of stationPlaces) {
          const stationId = place.id.slice("station:".length);
          const expectedHex = demoEngine.getStationHex(stationId);
          expect(expectedHex).not.toBeNull();
          const [expectedLat, expectedLng] = cellToLatLng(expectedHex!);
          expect([place.lat, place.lng]).toEqual([expectedLat, expectedLng]);

          const cell = byH3.get(expectedHex!);
          expect(cell?.nearestStationId).toBe(stationId);
          expect(cell?.nearestStationMins).toBe(0);
        }
      }
    }
  });
});
