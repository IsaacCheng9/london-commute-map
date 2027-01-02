import { describe, expect, it, vi } from "vitest";
import {
  hasHexGeometry,
  resetHexRegistryForTests,
  setH3TestFallbackForTests,
} from "../src/shared/h3";
import {
  extractPackedH3Indexes,
  packIsochrone,
  unpackIsochrone,
  type PackedIsochrone,
} from "../src/worker/isochroneReply";
import { restoreH3TestFallbackForTests } from "./setup";
import {
  getOfficeHub,
  hubToPinInput,
  type HexCommuteCell,
  type IsochroneResponse,
} from "../src/worker/types";
import {
  RouterWorkerClient,
  SupersededRequestError,
} from "../src/worker/workerClient";

// Keep the real functions, but count their calls.
vi.mock("../src/worker/isochroneReply", { spy: true });

const pinA = {
  ...hubToPinInput(getOfficeHub("bank_monument")),
  snappedStationId: "1",
  snappedStationName: "Bank",
  snapWalkMins: 0,
};
const pinB = {
  ...hubToPinInput(getOfficeHub("canary_wharf")),
  snappedStationId: "2",
  snappedStationName: "Canary Wharf",
  snapWalkMins: 2,
};
const bare: HexCommuteCell = {
  h3Index: "89194ac3293ffff",
  scheduledMins: null,
  p50Mins: null,
  p90Mins: null,
  medianRentGbp: 0,
  medianPriceKGbp: 0,
};

describe("isochrone replies", () => {
  it("preserves every field, including missing and explicitly undefined values", () => {
    const response: IsochroneResponse = {
      requestId: 7,
      engineSource: "wasm",
      mode: "p90",
      computeMs: 1.25,
      snapshotNotice: "Snapshot notice",
      snapshotModes: ["Tube", "Bus"],
      pinA,
      pinB,
      cells: [
        bare,
        {
          h3Index: "89194ac1403ffff",
          scheduledMins: 0,
          p50Mins: 12.5,
          p90Mins: null,
          medianRentGbp: 70000,
          medianRent1BedGbp: 1500,
          medianRent2BedGbp: 2100,
          medianRent3BedGbp: 3400,
          medianPriceKGbp: 429.25,
          crimeRatePer1k: 12.1,
          bestStationId: "01",
          bestStationName: "Bank",
          nearestStationId: "02",
          nearestStationName: "Monument",
          nearestStationMins: 0,
          coLocatedStations: [
            { id: "02", name: "Monument", mins: 0 },
            { id: "01", name: "Bank", mins: 1.5 },
          ],
          walkMins: 1.5,
          accessMode: "cycle",
          pinAMins: 1,
          pinBMins: null,
        },
        { ...bare, h3Index: "a", pinAMins: undefined },
        { ...bare, h3Index: "b", pinBMins: 0 },
        { ...bare, h3Index: "c" },
      ],
    };
    const packed = structuredClone(packIsochrone(response));
    expect(packed.fields[0]).toBe(packed.fields[4]);
    expect(extractPackedH3Indexes(packed)).toEqual(
      response.cells.map((cell) => cell.h3Index),
    );
    expect(unpackIsochrone(packed)).toStrictEqual(response);
    const empty = { ...response, cells: [], pinB: null };
    const packedEmpty = structuredClone(packIsochrone(empty));
    expect(extractPackedH3Indexes(packedEmpty)).toEqual([]);
    expect(unpackIsochrone(packedEmpty)).toStrictEqual(empty);
  });

  it("posts packed maps and resolves only the latest request with ordinary cells", async () => {
    setH3TestFallbackForTests(null);
    resetHexRegistryForTests();
    const { port1, port2 } = new MessageChannel();
    const client = new RouterWorkerClient(
      Object.assign(port1, { terminate: () => port1.close() }),
    );
    const replies: PackedIsochrone[] = [];
    port1.onmessage = ({ data }) => replies.push(data);
    vi.stubGlobal("self", port2);
    try {
      // Exercise the worker entry point and the client's real message listener.
      await import("../src/worker/routerWorker");
      port2.start();
      const request = {
        mode: "p50",
        trip: "morning",
        pinA,
        pinB,
        maxCutoffMins: 60,
      } as const;
      vi.mocked(unpackIsochrone).mockClear();
      const old = client.computeIsochrone({ ...request, pinB: null });
      const latest = client.computeIsochrone(request);
      await expect(old).rejects.toBeInstanceOf(SupersededRequestError);
      const result = await latest;
      expect(replies).toHaveLength(2);
      // Don't spend time unpacking a map that nobody will see.
      expect(unpackIsochrone).toHaveBeenCalledTimes(1);
      // Superseded packed reply still registered its unseen hex geometry.
      const supersededHexes = extractPackedH3Indexes(replies[0]!);
      expect(supersededHexes.length).toBeGreaterThan(0);
      expect(supersededHexes.every((h3) => hasHexGeometry(h3))).toBe(true);
      expect(replies[1]!.fields.length).toBeGreaterThan(0);
      expect(result).toStrictEqual(unpackIsochrone(replies[1]!));
      expect(result.pinB?.snappedStationName).toBe("Canary Wharf");
      expect(result.cells.some((cell) => typeof cell.pinBMins === "number")).toBe(
        true,
      );
    } finally {
      vi.unstubAllGlobals();
      client.dispose();
      port2.close();
      resetHexRegistryForTests();
      restoreH3TestFallbackForTests();
    }
  });
});
