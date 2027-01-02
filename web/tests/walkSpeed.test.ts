import { cellToLatLng } from "h3-js";
import { describe, expect, it, vi } from "vitest";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  LCMW_HEADER_BYTES,
  parseH3WalksBinary,
  type RemoteSnapshotBundle,
} from "../src/worker/snapshotClient";
import type { PinInput, WalkSpeed, WorkerResponse } from "../src/worker/types";
import { scaleWalksBytes, trimWalksBytes } from "../src/worker/walkSpeed";
import { WasmEngine } from "../src/worker/wasmEngine";

const hexes = ["89194ad1683ffff", "89195da6807ffff", "89195da6837ffff"];

/**
 * Lay out a walk file for three areas and two stations. By default, the last
 * area has one walk, the longest that the data holds.
 */
function makeBundle(
  offsets = [0, 2, 7],
  areas = [0, 1, 0, 1, 0, 1, 2],
  mins = [0, 45, 1, 8, 39, 40, 45],
): RemoteSnapshotBundle {
  const bytes = new Uint8Array(LCMW_HEADER_BYTES + 24 + 12 + 3 * mins.length);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("LCMW"));
  view.setUint16(4, 1, true);
  [3, 2, mins.length].forEach((n, i) => view.setUint32(8 + 4 * i, n, true));
  hexes.forEach((h3, i) => view.setBigUint64(20 + 8 * i, BigInt(`0x${h3}`), true));
  offsets.forEach((n, i) => view.setUint32(44 + 4 * i, n, true));
  areas.forEach((n, i) => view.setUint16(56 + 2 * i, n, true));
  bytes.set(mins, 56 + 2 * mins.length);
  return {
    timetableBytes: new Uint8Array(36),
    delaysBytes: new Uint8Array(12),
    walksBytes: bytes,
    rentsBytes: new Uint8Array(12),
    walks: parseH3WalksBinary(bytes),
    rents: { header: { numHexes: 0 }, hexH3Indices: [] },
  } as unknown as RemoteSnapshotBundle;
}

/** Make a router that finds no route, so that only walks reach anywhere. */
const makeRouter = (names = ["Victoria", "King's Cross St. Pancras"]) => ({
  num_stops: () => 2,
  num_hexes: () => 3,
  stop_name: (id: number) => names[id],
  load_walks: (_walks: Uint8Array) => {},
  load_cycles: () => {},
  has_cycles: () => false,
  hex_h3_indices_for_access: () => hexes.map((h3) => BigInt(`0x${h3}`)),
  query_isochrone_with_access: () => ({
    num_hexes: 3,
    scheduled_mins: [65535, 65535, 65535],
    p50_mins: [65535, 65535, 65535],
    p90_mins: [65535, 65535, 65535],
  }),
  explain_hex_with_access: () => {
    throw new Error("Unused.");
  },
});

describe("walking speed", () => {
  it.each([
    // 45 and 40 minutes become 51 and 46, which the engine would refuse.
    ["slower", [0, 1, 9, 45], [0, 0, 1, 0], [0, 1, 4]],
    ["faster", [0, 39, 1, 7, 34, 35, 39], [0, 1, 0, 1, 0, 1, 2], [0, 2, 7]],
  ] as const)("rewrites the walk file for a %s walker", (speed, mins, areas, offsets) => {
    const walks = parseH3WalksBinary(scaleWalksBytes(makeBundle(), speed));
    expect([...walks.edgeWalkMins]).toEqual(mins);
    expect([...walks.edgeHexIds]).toEqual(areas);
    expect([...walks.stationEdgeOffsets]).toEqual(offsets);
  });

  it("leaves the data alone at the normal speed", () => {
    const bundle = makeBundle();
    expect(scaleWalksBytes(bundle, "normal")).toBe(bundle.walksBytes);
  });

  it("reconstructs exact walk bytes from a trimmed prefix at every speed", () => {
    const bundle = makeBundle();
    const trimmed = trimWalksBytes(bundle.walks, bundle.walksBytes);
    expect(trimmed.byteLength).toBe(
      LCMW_HEADER_BYTES + 8 * bundle.walks.header.numHexes,
    );
    expect(trimmed.buffer).not.toBe(bundle.walksBytes.buffer);
    const fromPrefix = { walks: bundle.walks, walksBytes: trimmed };
    for (const speed of ["normal", "slower", "faster"] as const) {
      expect(scaleWalksBytes(fromPrefix, speed)).toEqual(
        scaleWalksBytes(bundle, speed),
      );
    }
  });

  // Buses and trains keep separate lists of nearest stops.
  it.each(["", " (Bus)"])(
    "keeps the nearest stop when rounding makes two walks equal%s",
    (suffix) => {
      // The farther stop comes first, and only the last area is near both.
      const names = [`Far${suffix}`, `Near${suffix}`];
      const bundle = makeBundle([0, 2, 4], [0, 2, 1, 2], [8, 12, 1, 11]);
      const [lat, lng] = cellToLatLng(hexes[2]!);
      const office = { label: "Office", lat, lng };
      const stopAt = (walkSpeed: WalkSpeed) => {
        const { pinA, cells } = new WasmEngine(
          {
            default: async () => undefined,
            WasmRouter: { from_snapshots: () => makeRouter(names) },
          },
          bundle,
          { walkSpeed },
        ).computeIsochrone({
          ...{ requestId: 1, mode: "p90", trip: "morning" },
          ...{ pinA: office, pinB: null, maxCutoffMins: 60 },
        });
        // Scale the walk to a station in its own area too.
        expect(cells[0]!.coLocatedStations?.[0]?.mins).toBe(
          suffix ? undefined : { slower: 9, normal: 8, faster: 7 }[walkSpeed],
        );
        return [pinA.snappedStationName, pinA.snapWalkMins, cells[2]!.nearestStationMins];
      };
      expect(stopAt("slower")).toEqual([names[1], 13, 13]);
      expect(stopAt("normal")).toEqual([names[1], 11, 11]);
      expect(stopAt("faster")).toEqual([names[1], 10, 10]);
    },
  );

  it("replaces only the walks, once a search needs another speed", async () => {
    const bundle = makeBundle();
    const loadWalks = vi.fn((_walks: Uint8Array) => {});
    const load = vi.fn(() => ({ ...makeRouter(), load_walks: loadWalks }));
    const messages: WorkerResponse[] = [];
    const handle = createRouterWorkerHandler({
      postMessage: (message) => messages.push(message),
      loadSnapshots: async () => bundle,
      importWasm: async () => ({
        default: async () => undefined,
        WasmRouter: { from_snapshots: load },
      }),
    });
    await handle({
      type: "INIT",
      requestId: 1,
      config: { snapshotBaseUrl: "https://r2.example.test/v1/" },
    });
    // 2 km north of the first area, so only a walk reaches it.
    const office = { label: "Office", hubId: "victoria", lat: 51.5113, lng: -0.1462 };
    const search = async (pinA: PinInput = office) => {
      await handle({
        type: "COMPUTE_ISOCHRONE",
        payload: {
          requestId: 2,
          mode: "p90",
          trip: "morning",
          pinA,
          pinB: null,
          maxCutoffMins: 60,
          maxAccessMins: 45,
        },
      });
      const { payload } = messages.at(-1) as Extract<
        WorkerResponse,
        { type: "ISOCHRONE_RESULT" }
      >;
      return payload.cells.map((cell) => [cell.p90Mins, cell.nearestStationMins]);
    };
    const setSpeed = (walkSpeed: WalkSpeed) =>
      handle({ type: "SET_WALK_SPEED", walkSpeed });

    expect(await search()).toEqual([
      [28, 0],
      [null, 8],
      [null, 45],
    ]);
    await setSpeed("slower");
    expect(loadWalks).not.toHaveBeenCalled();
    // The last area's only walk is now longer than anyone can choose.
    expect(await search()).toEqual([
      [31, 0],
      [null, 9],
    ]);
    await search();
    expect(loadWalks.mock.calls).toEqual([[scaleWalksBytes(bundle, "slower")]]);
    // The map does cover that area, so say that its station is too far.
    const [lat, lng] = cellToLatLng(hexes[2]!);
    await expect(search({ label: "Lab", lat, lng })).rejects.toThrow();
    expect(messages.at(-1)).toMatchObject({
      message: expect.stringContaining(
        "No mapped station within a 30-minute walk of Lab.",
      ),
    });

    // Going back uses the original walk data, so nothing is rounded twice.
    await setSpeed("normal");
    expect(await search()).toEqual([
      [28, 0],
      [null, 8],
      [null, 45],
    ]);
    expect(loadWalks.mock.lastCall![0]).toEqual(bundle.walksBytes);
    // Reading the timetable again takes seconds on a slow phone.
    expect(load).toHaveBeenCalledTimes(1);
  });
});
