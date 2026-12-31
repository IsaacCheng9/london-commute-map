import { cellToLatLng } from "h3-js";
import { describe, expect, it, vi } from "vitest";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  LCMW_HEADER_BYTES,
  parseH3WalksBinary,
  type RemoteSnapshotBundle,
} from "../src/worker/snapshotClient";
import type { PinInput, WalkSpeed, WorkerResponse } from "../src/worker/types";
import { withWalkSpeed } from "../src/worker/walkSpeed";

const hexes = ["89194ad1683ffff", "89195da6807ffff", "89195da6837ffff"];

/**
 * Lay out a walk file for three areas and two stations. The last area has one
 * walk, the longest that the data holds.
 */
function makeBundle(): RemoteSnapshotBundle {
  const offsets = [0, 2, 7];
  const areas = [0, 1, 0, 1, 0, 1, 2];
  const mins = [0, 45, 1, 8, 39, 40, 45];
  const bytes = new Uint8Array(LCMW_HEADER_BYTES + 24 + 12 + 21);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("LCMW"));
  view.setUint16(4, 1, true);
  [3, 2, 7].forEach((n, i) => view.setUint32(8 + 4 * i, n, true));
  hexes.forEach((h3, i) => view.setBigUint64(20 + 8 * i, BigInt(`0x${h3}`), true));
  offsets.forEach((n, i) => view.setUint32(44 + 4 * i, n, true));
  areas.forEach((n, i) => view.setUint16(56 + 2 * i, n, true));
  bytes.set(mins, 70);
  return {
    timetableBytes: new Uint8Array(36),
    delaysBytes: new Uint8Array(12),
    walksBytes: bytes,
    rentsBytes: new Uint8Array(12),
    walks: parseH3WalksBinary(bytes),
    rents: { header: { numHexes: 0 }, hexH3Indices: [] },
  } as unknown as RemoteSnapshotBundle;
}

describe("walking speed", () => {
  it.each([
    // 45 and 40 minutes become 51 and 46, which the engine would refuse.
    ["slower", [0, 1, 9, 45], [0, 1, 4]],
    ["faster", [0, 39, 1, 7, 34, 35, 39], [0, 2, 7]],
  ] as const)("rewrites the walk file for a %s walker", (speed, mins, offsets) => {
    const { walks, walksBytes } = withWalkSpeed(makeBundle(), speed);
    expect([...walks.edgeWalkMins]).toEqual(mins);
    expect([...walks.stationEdgeOffsets]).toEqual(offsets);
    // The engine reads the bytes, and the page reads the parsed walks.
    expect(parseH3WalksBinary(walksBytes)).toEqual(walks);
  });

  it("leaves the data alone at the normal speed", () => {
    const bundle = makeBundle();
    expect(withWalkSpeed(bundle, "normal")).toBe(bundle);
  });

  it("replaces the engine once, when a search needs another speed", async () => {
    const bundle = makeBundle();
    const free = vi.fn();
    const load = vi.fn((..._files: Uint8Array[]) => ({
      free,
      num_stops: () => 2,
      num_hexes: () => 3,
      stop_name: (id: number) => ["Victoria", "King's Cross St. Pancras"][id],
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
    }));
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
    expect(load).toHaveBeenCalledTimes(1);
    // The last area's only walk is now longer than anyone can choose.
    expect(await search()).toEqual([
      [31, 0],
      [null, 9],
    ]);
    await search();
    expect(load).toHaveBeenCalledTimes(2);
    expect(free).toHaveBeenCalledTimes(1);
    expect(load.mock.lastCall![2]).toEqual(
      withWalkSpeed(bundle, "slower").walksBytes,
    );
    // The map does cover that area, so say that its station is too far.
    const [lat, lng] = cellToLatLng(hexes[2]!);
    await expect(search({ label: "Lab", lat, lng })).rejects.toThrow();
    expect(messages.at(-1)).toMatchObject({
      message: expect.stringContaining(
        "No mapped station within a 30-minute walk of Lab.",
      ),
    });

    // Going back uses the original file, so nothing is rounded twice.
    await setSpeed("normal");
    expect(await search()).toEqual([
      [28, 0],
      [null, 8],
      [null, 45],
    ]);
    expect(load.mock.lastCall![2]).toBe(bundle.walksBytes);
  });
});
