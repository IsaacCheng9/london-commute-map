import { cellToLatLng, latLngToCell } from "h3-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { estimateDirectWalkMins } from "../src/worker/directWalk";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  parseH3WalksBinary,
  type RemoteSnapshotBundle,
} from "../src/worker/snapshotClient";
import {
  getOfficeHub,
  hubToPinInput,
  type WorkerResponse,
} from "../src/worker/types";
import { WasmEngine } from "../src/worker/wasmEngine";
import {
  buildLcmw,
  cleanupRouterWorkerHarness,
  describeRisk,
  farringdonHex,
  first,
  kingsCrossPin,
  makeMockBundle,
  risk,
  second,
  walkAlternativeHex,
} from "./routerWorkerHarness";

describe("routerWorker route explanations and direct-walk rescue", () => {
  afterEach(cleanupRouterWorkerHarness);

  it("derives station and platform stop coordinates from h3_walks.bin in WasmEngine", async () => {
    const bundle = makeMockBundle();
    // Station 0 ("Canary Wharf"): edges to hex 0 (walk 9) and hex 1 (walk 2) -> picks hex 1.
    // Station 1 ("King's Cross St. Pancras"): edge to hex 0 (walk 3) -> picks hex 0.
    // Stop 2 ("King's Cross St. Pancras (Victoria)"): platform stop -> falls back to stop 1.
    // Stop 3 ("Custom Platform"): falls back via 0-min transfer from stop 0.
    const customBundle: RemoteSnapshotBundle = {
      ...bundle,
      timetable: { ...bundle.timetable, numStops: 4 },
      walks: {
        header: {
          ...bundle.walks.header,
          numStations: 2,
          numEdges: 3,
        },
        hexH3Indices: [first, second],
        stationEdgeOffsets: new Uint32Array([0, 2, 3]),
        edgeHexIds: new Uint16Array([0, 1, 0]),
        edgeWalkMins: new Uint8Array([9, 2, 3]),
      },
    };

    const stopNames = [
      "Canary Wharf",
      "King's Cross St. Pancras",
      "King's Cross St. Pancras (Victoria)",
      "Custom Platform",
    ];
    const times = {
      num_hexes: 2,
      scheduled_mins: [20, 15],
      p50_mins: [22, 18],
      p90_mins: [28, 25],
    };
    const router = {
      num_stops: () => 4,
      num_hexes: () => 2,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => times),
      explain_hex_with_access: vi.fn((id: number) => ({
        hex_index: BigInt(id),
        h3_index: BigInt("0x" + second),
        best_station_name: "Canary Wharf",
        walk_mins: 2,
        scheduled_mins: 15,
        p50_mins: 18,
        p90_mins: 25,
        dominant_risk: risk("Risk"),
        legs: [
          {
            kind: "Transfer" as const,
            from_stop_id: 0,
            from_stop_name: "Canary Wharf",
            to_stop_id: 3,
            to_stop_name: "Custom Platform",
            duration_mins: 0,
            p_cancel_bps: 0,
            p90_delay_s: 0,
          },
          {
            kind: "Transit" as const,
            route_name: "Victoria Line",
            mode: "Tube" as const,
            from_stop_id: 3,
            from_stop_name: "Custom Platform",
            to_stop_id: 2,
            to_stop_name: "King's Cross St. Pancras (Victoria)",
            duration_mins: 13,
            p_cancel_bps: 30,
            p90_delay_s: 120,
          },
        ],
      })),
    };
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => customBundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });

    const canaryWharfPin = hubToPinInput(getOfficeHub("canary_wharf"));
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 2,
      h3Index: second,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: canaryWharfPin,
    });

    const [firstLat, firstLng] = cellToLatLng(first);
    const [secondLat, secondLng] = cellToLatLng(second);
    expect(messages[1]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        homeCoords: [secondLng, secondLat],
        officeCoords: [kingsCrossPin.lng, kingsCrossPin.lat],
        pinBOfficeCoords: [canaryWharfPin.lng, canaryWharfPin.lat],
        legs: [
          {
            routeName: "Transfer",
            fromCoords: [secondLng, secondLat],
            toCoords: [secondLng, secondLat],
          },
          {
            routeName: "Victoria Line",
            mode: "tube",
            fromCoords: [secondLng, secondLat],
            toCoords: [firstLng, firstLat],
          },
        ],
      },
    });
  });

  it("names the stops each rail leg passes, and when, using the timetable's routes", async () => {
    const nodeFsModule = "node:fs";
    const { readFileSync } = (await import(nodeFsModule)) as {
      readFileSync(path: URL): Uint8Array;
    };
    // The golden timetable has one route, "R", calling at stops 0, 1 and 2.
    const timetableBytes = new Uint8Array(
      readFileSync(
        new URL(
          "../../engine/router-core/tests/golden/timetable.bin",
          import.meta.url,
        ),
      ),
    );
    let departureMins: number | undefined = 481;
    const stopNames = [
      "Canary Wharf",
      "King's Cross St. Pancras",
      "Angel",
      "King's Cross St. Pancras",
    ];
    const wasmEngine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: {
          from_snapshots: () => ({
            num_stops: () => 4,
            num_hexes: () => 2,
            stop_name: (id: number) => stopNames[id],
            load_walks: vi.fn(),
            load_cycles: vi.fn(),
            has_cycles: () => false,
            hex_h3_indices_for_access: () =>
              BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
            query_isochrone_with_access: () => ({
              num_hexes: 2,
              scheduled_mins: [25, 22],
              p50_mins: [27, 24],
              p90_mins: [32, 29],
            }),
            explain_hex_with_access: (id: number) => ({
              hex_index: BigInt(id),
              h3_index: BigInt("0x" + second),
              best_station_name: "Canary Wharf",
              walk_mins: 2,
              scheduled_mins: 22,
              p50_mins: 24,
              p90_mins: 29,
              legs: [
                {
                  kind: "Transit" as const,
                  route_name: "R",
                  mode: "Dlr" as const,
                  from_stop_id: 0,
                  from_stop_name: "Canary Wharf",
                  to_stop_id: 2,
                  to_stop_name: "Angel",
                  departure_mins: departureMins,
                  duration_mins: 19,
                  p_cancel_bps: 0,
                  p90_delay_s: 0,
                },
              ],
            }),
          }),
        },
      },
      { ...makeMockBundle(), timetableBytes },
    );
    const explainStops = () => {
      const [leg] = wasmEngine.explainHex(
        second,
        "p90",
        "morning",
        hubToPinInput(getOfficeHub("kings_cross")),
        null,
      ).legs;
      return [leg?.viaStops, leg?.viaDepartureMins];
    };
    const viaStops = ["King's Cross St. Pancras"];
    expect(explainStops()).toEqual([viaStops, [490]]);
    // Fall back to the route's stops, without times, when no train matches.
    for (departureMins of [482, undefined]) {
      expect(explainStops()).toEqual([viaStops, undefined]);
    }
    // Name a station once if trains arrive and depart at separate stops.
    departureMins = 481;
    const times = [[481, 481], [488, 65535], [65535, 491], [500, 500]] as const;
    const pattern = {
      stops: Uint16Array.of(0, 1, 3, 2),
      numTrips: 1,
      readWindows: () => 1,
      readTimes: (_: number, position: number) => times[position]!,
    };
    wasmEngine["timetable"].routeStops = new Map([["R", [pattern]]]);
    expect(explainStops()).toEqual([viaStops, [491]]);
    // An evening train at the same times is not the one, so the time is unknown.
    const evening = { ...pattern, readWindows: () => 4 };
    wasmEngine["timetable"].routeStops = new Map([["R", [evening]]]);
    expect(explainStops()).toEqual([viaStops, undefined]);
  });

  it("labels non-zero entrance-to-platform legs as Station entry/exit and preserves coordinates", async () => {
    const bundle = makeMockBundle();
    const customBundle: RemoteSnapshotBundle = {
      ...bundle,
      timetable: { ...bundle.timetable, numStops: 5 },
      walks: {
        header: {
          ...bundle.walks.header,
          numStations: 2,
          numEdges: 2,
        },
        hexH3Indices: [first, second],
        stationEdgeOffsets: new Uint32Array([0, 1, 2]),
        edgeHexIds: new Uint16Array([1, 0]),
        edgeWalkMins: new Uint8Array([2, 3]),
      },
    };

    const stopNames = [
      "Canary Wharf",
      "King's Cross St. Pancras",
      "Canary Wharf (Jubilee)",
      "King's Cross St. Pancras (Victoria)",
      "King's Cross St. Pancras (Circle, Metropolitan)",
    ];
    const times = {
      num_hexes: 2,
      scheduled_mins: [25, 22],
      p50_mins: [27, 24],
      p90_mins: [32, 29],
    };
    const router = {
      num_stops: () => stopNames.length,
      num_hexes: () => 2,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from([BigInt(`0x${first}`), BigInt(`0x${second}`)]),
      ),
      query_isochrone_with_access: vi.fn(() => times),
      explain_hex_with_access: vi.fn((id: number) => ({
        hex_index: BigInt(id),
        h3_index: BigInt("0x" + second),
        best_station_name: "Canary Wharf",
        walk_mins: 2,
        scheduled_mins: 22,
        p50_mins: 24,
        p90_mins: 29,
        dominant_risk: risk("Risk"),
        legs: [
          {
            kind: "Transfer" as const,
            from_stop_id: 0,
            from_stop_name: "Canary Wharf",
            to_stop_id: 2,
            to_stop_name: "Canary Wharf (Jubilee)",
            duration_mins: 3,
            p_cancel_bps: 0,
            p90_delay_s: 0,
          },
          {
            kind: "Transit" as const,
            route_name: "Jubilee line",
            mode: "Tube" as const,
            from_stop_id: 2,
            from_stop_name: "Canary Wharf (Jubilee)",
            to_stop_id: 3,
            to_stop_name: "King's Cross St. Pancras (Victoria)",
            departure_mins: 490,
            duration_mins: 10,
            p_cancel_bps: 20,
            p90_delay_s: 60,
          },
          {
            kind: "Transfer" as const,
            from_stop_id: 3,
            from_stop_name: "King's Cross St. Pancras (Victoria)",
            to_stop_id: 4,
            to_stop_name: "King's Cross St. Pancras (Circle, Metropolitan)",
            duration_mins: 5,
            p_cancel_bps: 0,
            p90_delay_s: 0,
          },
          {
            kind: "Transfer" as const,
            from_stop_id: 4,
            from_stop_name: "King's Cross St. Pancras (Circle, Metropolitan)",
            to_stop_id: 1,
            to_stop_name: "King's Cross St. Pancras",
            duration_mins: 1,
            p_cancel_bps: 0,
            p90_delay_s: 0,
          },
          {
            kind: "Transfer" as const,
            from_stop_id: 0,
            from_stop_name: "Canary Wharf",
            to_stop_id: 3,
            to_stop_name: "King's Cross St. Pancras (Victoria)",
            duration_mins: 6,
            p_cancel_bps: 0,
            p90_delay_s: 0,
          },
        ],
      })),
    };
    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => customBundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 2,
      h3Index: second,
      mode: "scheduled",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
    });

    const [firstLat, firstLng] = cellToLatLng(first);
    const [secondLat, secondLng] = cellToLatLng(second);
    expect(messages[1]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        legs: [
          {
            routeName: "Station entry",
            fromStop: "Canary Wharf",
            toStop: "Canary Wharf (Jubilee)",
            durationMins: 3,
            fromCoords: [secondLng, secondLat],
            toCoords: [secondLng, secondLat],
          },
          {
            routeName: "Jubilee line",
            mode: "tube",
            departureMins: 490,
            fromCoords: [secondLng, secondLat],
            toCoords: [firstLng, firstLat],
          },
          {
            routeName: "Transfer",
            fromStop: "King's Cross St. Pancras (Victoria)",
            toStop: "King's Cross St. Pancras (Circle, Metropolitan)",
            durationMins: 5,
            fromCoords: [firstLng, firstLat],
            toCoords: [firstLng, firstLat],
          },
          {
            routeName: "Station exit",
            fromStop: "King's Cross St. Pancras (Circle, Metropolitan)",
            toStop: "King's Cross St. Pancras",
            durationMins: 1,
            fromCoords: [firstLng, firstLat],
            toCoords: [firstLng, firstLat],
          },
          {
            routeName: "Transfer",
            fromStop: "Canary Wharf",
            toStop: "King's Cross St. Pancras (Victoria)",
            durationMins: 6,
            fromCoords: [secondLng, secondLat],
            toCoords: [firstLng, firstLat],
          },
        ],
      },
    });
  });

  it("applies direct-walk capping, rescues unreachable nearby cells, and returns walk alternatives in WasmEngine", async () => {
    const base = makeMockBundle();
    // Three hexes:
    // 0: farringdonHex (30 min walk to King's Cross, 101 min to Canary Wharf)
    // 1: walkAlternativeHex (35 min walk to King's Cross -> shown as alternative, not capped)
    // 2: first (68 min walk to King's Cross -> neither capped nor alternative)
    const walkBundle: RemoteSnapshotBundle = {
      ...base,
      walks: {
        header: {
          ...base.walks.header,
          numHexes: 3,
          numStations: 2,
          numEdges: 3,
        },
        hexH3Indices: [farringdonHex, walkAlternativeHex, first],
        stationEdgeOffsets: new Uint32Array([0, 1, 3]),
        edgeHexIds: new Uint16Array([0, 1, 2]),
        edgeWalkMins: new Uint8Array([4, 5, 6]),
      },
      rents: {
        header: { ...base.rents.header, numHexes: 0 },
        hexH3Indices: [],
        medianRentGbp: new Uint16Array([]),
        medianRent1BedGbp: new Uint16Array([]),
        medianRent2BedGbp: new Uint16Array([]),
        medianRent3BedGbp: new Uint16Array([]),
        medianPriceKGbp: new Uint16Array([]),
        priceSalesCount: new Uint16Array([]),
        lastSoldDays: new Uint16Array([]),
      },
    };

    const farWalk = estimateDirectWalkMins(
      ...cellToLatLng(farringdonHex),
      kingsCrossPin.lat,
      kingsCrossPin.lng,
    );
    const altWalk = estimateDirectWalkMins(
      ...cellToLatLng(walkAlternativeHex),
      kingsCrossPin.lat,
      kingsCrossPin.lng,
    );
    expect(farWalk).toBe(30);
    expect(altWalk).toBe(35);

    const router = {
      num_stops: () => 2,
      num_hexes: () => 3,
      stop_name: (id: number) => ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: vi.fn(() =>
        BigUint64Array.from(
          walkBundle.walks.hexH3Indices.map((h) => BigInt(`0x${h}`)),
        ),
      ),
      query_isochrone_with_access: vi.fn((stop: number, direction: number) => {
        if (stop === 1) {
          // King's Cross:
          // hex 0 (30-min walk): sched 14 (transit faster), p50 22, p90 42 (capped -> 30)
          // hex 1 (35-min walk): sched 18, p50 24, p90 45 (uncapped -> 45)
          // hex 2 (68-min walk): sched 25, p50 30, p90 50
          return direction
            ? {
                num_hexes: 3,
                scheduled_mins: [65535, 65535, 65535],
                p50_mins: [65535, 65535, 65535],
                p90_mins: [65535, 65535, 65535],
              }
            : {
                num_hexes: 3,
                scheduled_mins: [14, 18, 25],
                p50_mins: [22, 24, 30],
                p90_mins: [42, 45, 50],
              };
        }
        // Canary Wharf (far from all 3 hexes): p90 = 36 for hex 0.
        return {
          num_hexes: 3,
          scheduled_mins: [20, 22, 30],
          p50_mins: [26, 28, 35],
          p90_mins: [36, 38, 44],
        };
      }),
      explain_hex_with_access: vi.fn((id: number, stop: number, direction: number) => {
        const h3 = walkBundle.walks.hexH3Indices[id]!;
        if (stop === 1 && id === 0) {
          return {
            hex_index: BigInt(id),
            h3_index: BigInt("0x" + h3),
            best_station_name: direction ? undefined : "Farringdon",
            walk_mins: direction ? undefined : 4,
            scheduled_mins: direction ? 65535 : 14,
            p50_mins: direction ? 65535 : 22,
            p90_mins: direction ? 65535 : 42,
            dominant_risk: risk("Thameslink delays"),
            legs: direction
              ? []
              : [
                  {
                    kind: "Transit" as const,
                    route_name: "Thameslink",
                    mode: "NationalRail" as const,
                    from_stop_name: "Farringdon",
                    to_stop_name: "King's Cross St. Pancras",
                    duration_mins: 10,
                    p_cancel_bps: 500,
                    p90_delay_s: 900,
                  },
                ],
          };
        }
        if (stop === 1 && id === 1) {
          return {
            hex_index: BigInt(id),
            h3_index: BigInt("0x" + h3),
            best_station_name: "Barbican",
            walk_mins: 5,
            scheduled_mins: 18,
            p50_mins: 24,
            p90_mins: 45,
            dominant_risk: risk("Circle line to Edgware Road (Circle Line)"),
            legs: [
              {
                kind: "Transit" as const,
                route_name: "Circle line",
                mode: "Tube" as const,
                from_stop_name: "Barbican",
                to_stop_name: "King's Cross St. Pancras",
                duration_mins: 13,
                p_cancel_bps: 200,
                p90_delay_s: 480,
              },
            ],
          };
        }
        return {
          hex_index: BigInt(id),
          h3_index: BigInt("0x" + h3),
          best_station_name: "Farringdon",
          walk_mins: 4,
          scheduled_mins: 20,
          p50_mins: 26,
          p90_mins: 36,
          dominant_risk: risk("Elizabeth line delays"),
          legs: [
            {
              kind: "Transit" as const,
              route_name: "Elizabeth line",
              mode: "Elizabeth" as const,
              from_stop_name: "Farringdon",
              to_stop_name: "Canary Wharf",
              duration_mins: 16,
              p_cancel_bps: 290,
              p90_delay_s: 480,
            },
          ],
        };
      }),
    };

    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => walkBundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });

    // Single-pin isochrone caps hex 0 p90 (42 -> 30), while leaving hex 1
    // (35-min walk) uncapped (p90 = 45).
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 2,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        maxCutoffMins: 60,
      },
    });
    expect(messages[1]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          {
            h3Index: farringdonHex,
            scheduledMins: 14,
            p50Mins: 22,
            p90Mins: 30,
          },
          {
            h3Index: walkAlternativeHex,
            scheduledMins: 18,
            p50Mins: 24,
            p90Mins: 45,
          },
          {
            h3Index: first,
            scheduledMins: 25,
            p50Mins: 30,
            p90Mins: 50,
          },
        ],
      },
    });

    // EXPLAIN_HEX on hex 0 in scheduled mode keeps transit legs and exposes directWalkMins = 30.
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 3,
      h3Index: farringdonHex,
      mode: "scheduled",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
    });
    expect(messages[2]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "Farringdon",
        walkMins: 4,
        directWalkMins: 30,
        degradationDriver: describeRisk("Thameslink delays"),
        legs: [{ routeName: "Thameslink" }],
      },
    });

    // EXPLAIN_HEX on hex 0 in p90 mode switches to a clean walk-only route (42 > 30).
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 4,
      h3Index: farringdonHex,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
    });
    expect(messages[3]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "King's Cross",
        walkMins: 30,
        directWalkMins: 30,
        legs: [],
        degradationDriver:
          "Walking distance directly to King's Cross (about 30 min). No rail reliability penalty applies.",
      },
    });

    // EXPLAIN_HEX on hex 0 on the way home rescues unreachable cell as a homebound direct walk.
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 5,
      h3Index: farringdonHex,
      mode: "p90",
      trip: "evening",
      pinA: kingsCrossPin,
      pinB: null,
    });
    expect(messages[4]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "King's Cross",
        walkMins: 30,
        directWalkMins: 30,
        legs: [],
        degradationDriver:
          "Walking distance directly from King's Cross (about 30 min). No rail reliability penalty applies.",
      },
    });

    // A walk on from the station ends at the office, not at the preset.
    await handler({
      ...{ type: "EXPLAIN_HEX", requestId: 6, h3Index: farringdonHex },
      ...{ mode: "p90", trip: "morning", maxAccessMins: 45 },
      ...{ pinA: { ...kingsCrossPin, officeWalkMins: 6 }, pinB: null },
    });
    expect(messages.pop()).toMatchObject({
      explanation: {
        degradationDriver:
          "Walking distance directly to your office (about 36 min). No rail reliability penalty applies.",
      },
    });

    // EXPLAIN_HEX on hex 1 (35-min walk) keeps transit even when p90 is 45, and still exposes directWalkMins = 35.
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 6,
      h3Index: walkAlternativeHex,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
    });
    expect(messages[5]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "Barbican",
        walkMins: 5,
        directWalkMins: 35,
        p90Mins: 45,
        legs: [{ routeName: "Circle line" }],
        degradationDriver:
          "Biggest risk – Circle line: Barbican → King's Cross St. Pancras, 2.0% cancelled, 8 min late on a bad day (P90)",
      },
    });

    // Couple mode caps Pin A (42 -> 30) BEFORE combining with Pin B (36), yielding max(30, 36) = 36 (not 42).
    const canaryWharfPin = hubToPinInput(getOfficeHub("canary_wharf"));
    await handler({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        requestId: 7,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: canaryWharfPin,
        maxCutoffMins: 60,
      },
    });
    expect(messages[6]).toMatchObject({
      type: "ISOCHRONE_RESULT",
      payload: {
        cells: [
          { h3Index: farringdonHex, p90Mins: 36 },
          { h3Index: walkAlternativeHex, p90Mins: 45 },
          { h3Index: first, p90Mins: 50 },
        ],
      },
    });

    await handler({
      type: "EXPLAIN_HEX",
      requestId: 8,
      h3Index: farringdonHex,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: canaryWharfPin,
    });
    expect(messages[7]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "Farringdon",
        walkMins: 4,
        directWalkMins: 30,
        pinAStationName: "King's Cross",
        pinAWalkMins: 30,
        legs: [],
        pinBStationName: "Farringdon",
        pinBWalkMins: 4,
        pinBLegs: [{ routeName: "Elizabeth line" }],
        degradationDriver: `The longer commute is for Canary Wharf. ${describeRisk("Elizabeth line delays")}`,
      },
    });
    expect(
      (messages[7] as Extract<WorkerResponse, { type: "EXPLAIN_RESULT" }>)
        .explanation.pinBDirectWalkMins,
    ).toBeUndefined();

    // Couple mode with Pin B within 35 min direct walk populates pinBDirectWalkMins cleanly
    // (both as a walk-only alternative in scheduled mode and as a direct-walk route in p90 mode).
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 9,
      h3Index: walkAlternativeHex,
      mode: "scheduled",
      trip: "morning",
      pinA: canaryWharfPin,
      pinB: kingsCrossPin,
    });
    expect(messages[8]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "Farringdon",
        walkMins: 4,
        pinAStationName: "Farringdon",
        pinAWalkMins: 4,
        legs: [{ routeName: "Elizabeth line" }],
        pinBStationName: "Barbican",
        pinBWalkMins: 5,
        pinBDirectWalkMins: 35,
        pinBLegs: [{ routeName: "Circle line" }],
      },
    });
    expect(
      (messages[8] as Extract<WorkerResponse, { type: "EXPLAIN_RESULT" }>)
        .explanation.directWalkMins,
    ).toBeUndefined();

    await handler({
      type: "EXPLAIN_HEX",
      requestId: 10,
      h3Index: farringdonHex,
      mode: "p90",
      trip: "morning",
      pinA: canaryWharfPin,
      pinB: kingsCrossPin,
    });
    expect(messages[9]).toMatchObject({
      type: "EXPLAIN_RESULT",
      explanation: {
        bestStationName: "Farringdon",
        walkMins: 4,
        pinAStationName: "Farringdon",
        pinAWalkMins: 4,
        legs: [{ routeName: "Elizabeth line" }],
        pinBStationName: "King's Cross",
        pinBWalkMins: 30,
        pinBDirectWalkMins: 30,
        pinBLegs: [],
      },
    });
    expect(
      (messages[9] as Extract<WorkerResponse, { type: "EXPLAIN_RESULT" }>)
        .explanation.directWalkMins,
    ).toBeUndefined();
  });

  it("reports an access-limit message when WASM explainHex returns no best station or dominant risk", async () => {
    const bundle: RemoteSnapshotBundle = {
      ...makeMockBundle(),
      cyclesBytes: new Uint8Array([76, 67, 77, 87]),
    };
    const hexes = BigUint64Array.from([
      BigInt(`0x${first}`),
      BigInt(`0x${second}`),
    ]);
    const router = {
      num_stops: () => 2,
      num_hexes: () => 2,
      stop_name: (id: number) =>
        ["Canary Wharf", "King's Cross St. Pancras"][id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: vi.fn(() => true),
      hex_h3_indices_for_access: vi.fn(() => hexes),
      query_isochrone_with_access: vi.fn(() => ({
        num_hexes: 2,
        scheduled_mins: [65535, 65535],
        p50_mins: [65535, 65535],
        p90_mins: [65535, 65535],
      })),
      explain_hex_with_access: vi.fn(
        (
          id: number,
        ): {
          hex_index: bigint;
          h3_index: bigint;
          best_station_name?: string;
          walk_mins?: number;
          access_mode?: string;
          scheduled_mins: number;
          p50_mins: number;
          p90_mins: number;
          dominant_risk?: ReturnType<typeof risk>;
          legs: never[];
        } => ({
          hex_index: BigInt(id),
          h3_index: BigInt("0x" + second),
          best_station_name: undefined,
          walk_mins: undefined,
          access_mode: undefined,
          scheduled_mins: 65535,
          p50_mins: 65535,
          p90_mins: 65535,
          dominant_risk: undefined,
          legs: [],
        }),
      ),
    };

    const messages: WorkerResponse[] = [];
    const handler = createRouterWorkerHandler({
      postMessage: (msg) => messages.push(msg),
      loadSnapshots: async () => bundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      }),
    });

    await handler({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });

    const cases = [
      {
        accessMode: "walk" as const,
        maxAccessMins: 10,
        expected: "No reachable station within your 10-minute walk limit.",
      },
      {
        accessMode: "cycle" as const,
        maxAccessMins: 15,
        expected: "No reachable station within your 15-minute cycle limit.",
      },
      {
        accessMode: "walk,cycle" as const,
        maxAccessMins: 12,
        expected:
          "No reachable station within your 12-minute walk or cycle limit.",
      },
    ];

    for (const [idx, testCase] of cases.entries()) {
      await handler({
        type: "EXPLAIN_HEX",
        requestId: idx + 2,
        h3Index: second,
        mode: "p90",
        trip: "morning",
        pinA: kingsCrossPin,
        pinB: null,
        accessMode: testCase.accessMode,
        maxAccessMins: testCase.maxAccessMins,
      });

      expect(messages[idx + 1]).toMatchObject({
        type: "EXPLAIN_RESULT",
        requestId: idx + 2,
        explanation: {
          h3Index: second,
          degradationDriver: testCase.expected,
        },
      });
    }

    // When best_station_name is present and dominant_risk is absent, keep the default fallback.
    router.explain_hex_with_access.mockImplementationOnce((id: number) => ({
      hex_index: BigInt(id),
      h3_index: BigInt("0x" + second),
      best_station_name: "Victoria",
      walk_mins: 6,
      access_mode: "walk",
      scheduled_mins: 20,
      p50_mins: 22,
      p90_mins: 28,
      dominant_risk: undefined,
      legs: [],
    }));
    await handler({
      type: "EXPLAIN_HEX",
      requestId: 10,
      h3Index: second,
      mode: "p90",
      trip: "morning",
      pinA: kingsCrossPin,
      pinB: null,
      accessMode: "walk",
      maxAccessMins: 10,
    });
    expect(messages[4]).toMatchObject({
      type: "EXPLAIN_RESULT",
      requestId: 10,
      explanation: {
        h3Index: second,
        bestStationName: "Victoria",
        degradationDriver: "No dominant risk reported.",
      },
    });
  });

  it("uses h3_walks.bin OSM edges for hub direct walks and blocks bogus cross-Thames walks to Canary Wharf", () => {
    const cw = getOfficeHub("canary_wharf");
    const cwPin = hubToPinInput(cw);
    const cwHex = latLngToCell(cw.lat, cw.lng, 9);
    // North-bank hex on the Isle of Dogs (real OSM walk edge = 15 min).
    const mudchuteHex = latLngToCell(51.4902, -0.0149, 9);
    // South-bank hexes across the Thames with no OSM walk edge to Canary Wharf.
    const rotherhitheHex = "89194ad22cfffff";
    const greenwichPeninsulaHex = "89194ad2053ffff";
    const northGreenwichHex = "89194ad201bffff";

    const hexes = [
      cwHex,
      mudchuteHex,
      rotherhitheHex,
      greenwichPeninsulaHex,
      northGreenwichHex,
    ].sort((a, b) => (BigInt(`0x${a}`) < BigInt(`0x${b}`) ? -1 : 1));
    const idOf = (h3: string) => hexes.indexOf(h3);

    // Stop 0: Canary Wharf (walk edges only to north-bank cwHex=0m, mudchuteHex=15m).
    // Stop 1: North Greenwich (south-bank station serving the 3 south-bank hexes).
    const cwEdges = [
      [idOf(cwHex), 0],
      [idOf(mudchuteHex), 15],
    ].sort(([a], [b]) => a! - b!);
    const ngEdges = [
      [idOf(rotherhitheHex), 8],
      [idOf(greenwichPeninsulaHex), 6],
      [idOf(northGreenwichHex), 2],
    ].sort(([a], [b]) => a! - b!);

    const walksBytes = buildLcmw(
      hexes,
      [0, cwEdges.length, cwEdges.length + ngEdges.length],
      [...cwEdges.map(([id]) => id!), ...ngEdges.map(([id]) => id!)],
      [...cwEdges.map(([, m]) => m!), ...ngEdges.map(([, m]) => m!)],
    );
    const walks = parseH3WalksBinary(walksBytes);
    const base = makeMockBundle();
    const bundle: RemoteSnapshotBundle = {
      ...base,
      timetable: { ...base.timetable, numStops: 2 },
      walksBytes,
      walks,
      rents: {
        header: { magic: "LCMR", version: 2, flags: 0, numHexes: hexes.length },
        hexH3Indices: hexes,
        medianRentGbp: new Uint16Array(hexes.length).fill(2200),
        medianRent1BedGbp: new Uint16Array(hexes.length).fill(1800),
        medianRent2BedGbp: new Uint16Array(hexes.length).fill(2400),
        medianRent3BedGbp: new Uint16Array(hexes.length).fill(3000),
        medianPriceKGbp: new Uint16Array(hexes.length).fill(500),
        priceSalesCount: new Uint16Array(hexes.length).fill(0),
        lastSoldDays: new Uint16Array(hexes.length).fill(0),
      },
    };

    const stopNames = ["Canary Wharf", "North Greenwich"];
    // Transit takes 34 min from the south-bank hexes and 25 min from Mudchute.
    const transitMins = hexes.map((h) =>
      h === cwHex ? 0 : h === mudchuteHex ? 25 : 34,
    );
    const router = {
      num_stops: () => 2,
      num_hexes: () => hexes.length,
      stop_name: (id: number) => stopNames[id],
      load_walks: vi.fn(),
      load_cycles: vi.fn(),
      has_cycles: () => false,
      hex_h3_indices_for_access: () =>
        BigUint64Array.from(hexes.map((h) => BigInt(`0x${h}`))),
      query_isochrone_with_access: () => ({
        num_hexes: hexes.length,
        scheduled_mins: transitMins,
        p50_mins: transitMins,
        p90_mins: transitMins,
      }),
      explain_hex_with_access: (hex: number) => ({
        hex_index: hex,
        h3_index: BigInt(`0x${hexes[hex]!}`),
        best_station_name:
          hexes[hex] === mudchuteHex ? "Mudchute" : "North Greenwich",
        walk_mins: 5,
        access_mode: "walk",
        scheduled_mins: transitMins[hex]!,
        p50_mins: transitMins[hex]!,
        p90_mins: transitMins[hex]!,
        legs: [
          {
            kind: "Transit" as const,
            route_name: "Jubilee line",
            mode: "Tube" as const,
            from_stop_name: "North Greenwich",
            to_stop_name: "Canary Wharf",
            duration_mins: 29,
            p_cancel_bps: 0,
            p90_delay_s: 0,
          },
        ],
      }),
    };

    const engine = new WasmEngine(
      {
        default: async () => undefined,
        WasmRouter: { from_snapshots: () => router },
      },
      bundle,
    );

    const iso = engine.computeIsochrone({
      requestId: 1,
      mode: "p90",
      trip: "morning",
      pinA: cwPin,
      pinB: null,
      maxCutoffMins: 60,
    });
    const byHex = new Map(iso.cells.map((c) => [c.h3Index, c]));

    // Mudchute uses its 15-min OSM walk edge from h3_walks.bin (beating 25-min transit).
    expect(byHex.get(mudchuteHex)?.p90Mins).toBe(15);
    const mudchuteExp = engine.explainHex(
      mudchuteHex,
      "p90",
      "morning",
      cwPin,
      null,
    );
    expect(mudchuteExp.walkMins).toBe(15);
    expect(mudchuteExp.legs).toEqual([]);

    // Walk speed scales the OSM edge (15 * 4.8 / 5.5 = 13 min faster).
    const faster = engine.atWalkSpeed("faster");
    expect(
      faster.explainHex(mudchuteHex, "p90", "morning", cwPin, null).walkMins,
    ).toBe(13);

    // None of the 3 south-bank hexes get bogus 15-30 min direct walks across the Thames.
    for (const southHex of [
      rotherhitheHex,
      greenwichPeninsulaHex,
      northGreenwichHex,
    ]) {
      expect(byHex.get(southHex)?.p90Mins).toBe(34);
      const exp = engine.explainHex(southHex, "p90", "morning", cwPin, null);
      expect(exp.p90Mins).toBe(34);
      expect(exp.directWalkMins).toBeUndefined();
      expect(exp.legs).toHaveLength(1);
    }

    // Custom workplace pin at Canary Wharf (no hubId) also avoids cross-Thames direct walks.
    const customCwPin = { label: "Canary Wharf Office", lat: cw.lat, lng: cw.lng };
    const customIso = engine.computeIsochrone({
      requestId: 2,
      mode: "p90",
      trip: "morning",
      pinA: customCwPin,
      pinB: null,
      maxCutoffMins: 60,
    });
    const customByHex = new Map(customIso.cells.map((c) => [c.h3Index, c]));
    for (const southHex of [
      rotherhitheHex,
      greenwichPeninsulaHex,
      northGreenwichHex,
    ]) {
      expect(customByHex.get(southHex)?.p90Mins).toBe(34);
      const exp = engine.explainHex(
        southHex,
        "p90",
        "morning",
        customCwPin,
        null,
      );
      expect(exp.directWalkMins).toBeUndefined();
      expect(exp.legs).toHaveLength(1);
    }
  });
});
