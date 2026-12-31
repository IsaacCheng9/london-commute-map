import { describe, expect, it, vi } from "vitest";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  LCMW_HEADER_BYTES,
  parseH3WalksBinary,
  type RemoteSnapshotBundle,
} from "../src/worker/snapshotClient";
import type { WalkSpeed, WorkerResponse } from "../src/worker/types";
import { withWalkSpeed } from "../src/worker/walkSpeed";

const hexes = ["89194ad1683ffff", "89195da6807ffff"];

/** Lay out a walk file for two areas and two stations, 0 and 1. */
function makeBundle(): RemoteSnapshotBundle {
  const offsets = [0, 2, 6];
  const areas = [0, 1, 0, 1, 0, 1];
  const mins = [0, 45, 1, 8, 39, 40];
  const bytes = new Uint8Array(LCMW_HEADER_BYTES + 16 + 12 + 18);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("LCMW"));
  view.setUint16(4, 1, true);
  [2, 2, 6].forEach((n, i) => view.setUint32(8 + 4 * i, n, true));
  hexes.forEach((h3, i) => view.setBigUint64(20 + 8 * i, BigInt(`0x${h3}`), true));
  offsets.forEach((n, i) => view.setUint32(36 + 4 * i, n, true));
  areas.forEach((n, i) => view.setUint16(48 + 2 * i, n, true));
  bytes.set(mins, 60);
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
    ["faster", [0, 39, 1, 7, 34, 35], [0, 2, 6]],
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
      num_hexes: () => 2,
      stop_name: (id: number) => ["Victoria", "King's Cross St. Pancras"][id],
      load_cycles: () => {},
      has_cycles: () => false,
      hex_h3_indices_for_access: () => hexes.map((h3) => BigInt(`0x${h3}`)),
      query_isochrone_with_access: () => ({
        num_hexes: 2,
        scheduled_mins: [65535, 65535],
        p50_mins: [65535, 65535],
        p90_mins: [65535, 65535],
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
    const search = async () => {
      await handle({
        type: "COMPUTE_ISOCHRONE",
        payload: {
          requestId: 2,
          mode: "p90",
          trip: "morning",
          // 2 km north of the first area, so only a walk reaches it.
          pinA: { label: "Office", hubId: "victoria", lat: 51.5113, lng: -0.1462 },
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
    ]);
    await setSpeed("slower");
    expect(load).toHaveBeenCalledTimes(1);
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

    // Going back uses the original file, so nothing is rounded twice.
    await setSpeed("normal");
    expect(await search()).toEqual([
      [28, 0],
      [null, 8],
    ]);
    expect(load.mock.lastCall![2]).toBe(bundle.walksBytes);
  });
});
