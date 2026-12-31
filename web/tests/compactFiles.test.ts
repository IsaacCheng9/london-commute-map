import { afterEach, describe, expect, it, vi } from "vitest";

import {
  restoreCompactBytes,
  sha256Hex,
  type CompactFile,
} from "../src/worker/compactFiles";
import { createRouterWorkerHandler } from "../src/worker/routerWorker";
import {
  loadRemoteBusSnapshots,
  loadRemoteSnapshots,
  parseSnapshotManifest,
} from "../src/worker/snapshotClient";
import type { WorkerResponse } from "../src/worker/types";
import { readGoldenFile } from "./goldenTimetable";

const fromHex = (hex: string) =>
  Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));

interface Case extends CompactFile {
  readonly name: string;
  readonly original: string;
  readonly compact: string;
}
const CASES = JSON.parse(
  new TextDecoder().decode(await readGoldenFile("compact.json")),
) as Case[];
const RENTS = await readGoldenFile("rents_v2.bin");
const [TIMETABLE, WALKS, DELAYS] = CASES as [Case, Case, Case];

describe("restoreCompactBytes", () => {
  it.each(CASES)("restores the golden $name", async (golden) => {
    const bytes = fromHex(golden.compact);
    restoreCompactBytes(bytes, golden.steps);
    expect(bytes).toEqual(fromHex(golden.original));
    expect(await sha256Hex(bytes)).toBe(golden.sha256);
  });
});

describe("loading compact files", () => {
  afterEach(() => vi.unstubAllGlobals());

  const listing = ({ sha256, steps }: Case) => ({ sha256, steps });
  const manifest = {
    schemaVersion: 1,
    snapshotId: "2027-01-03",
    builtAtUtc: "2027-01-03T03:30:00Z",
    modes: ["Tube"],
    coverageNote: "Tube",
    stations: 3,
    hexes: 3,
    delayProfiles: 2,
    hasCycles: true,
    compactFiles: {
      "timetable.bin": listing(TIMETABLE),
      "delays.bin": listing(DELAYS),
      "h3_walks.bin": listing(WALKS),
      "h3_cycles.bin": listing(WALKS),
      "timetable_buses.bin": listing(TIMETABLE),
      "h3_walks_buses.bin": listing(WALKS),
    },
  };
  const published = (): Record<string, Uint8Array | undefined> => ({
    "manifest.json": new TextEncoder().encode(JSON.stringify(manifest)),
    "rents.bin": RENTS,
    ...Object.fromEntries(
      Object.entries({
        timetable: TIMETABLE,
        delays: DELAYS,
        h3_walks: WALKS,
        h3_cycles: WALKS,
        timetable_buses: TIMETABLE,
        h3_walks_buses: WALKS,
      }).flatMap(([name, file]) => [
        [`${name}.bin`, fromHex(file.original)],
        [`${name}.compact.bin`, fromHex(file.compact)],
      ]),
    ),
  });
  /** Serve the files, and list the ones that were found. */
  function serve(files: Record<string, Uint8Array | undefined>) {
    const found: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const name = String(input).split("/").pop()!;
      const bytes = files[name];
      if (!bytes) return new Response(null, { status: 404 });
      found.push(name);
      return new Response(bytes.slice());
    };
    return { found, fetchImpl };
  }
  const damaged = (hex: string) => {
    const bytes = fromHex(hex);
    bytes[bytes.length - 1]! ^= 1;
    return bytes;
  };

  it("downloads only the compact copies when they are listed", async () => {
    const { found, fetchImpl } = serve(published());
    const rail = await loadRemoteSnapshots("https://r2.test/latest", fetchImpl);
    const buses = await loadRemoteBusSnapshots(
      "https://r2.test/latest",
      fetchImpl,
      rail.manifest,
    );
    for (const bytes of [rail.timetableBytes, buses.timetableBytes]) {
      expect(bytes).toEqual(fromHex(TIMETABLE.original));
    }
    for (const bytes of [rail.walksBytes, rail.cyclesBytes, buses.walksBytes]) {
      expect(bytes).toEqual(fromHex(WALKS.original));
    }
    expect(rail.delaysBytes).toEqual(fromHex(DELAYS.original));
    expect(
      found.filter((name) => /^(timetable|delays|h3_)/.test(name)).sort(),
    ).toEqual([
      "delays.compact.bin",
      "h3_cycles.compact.bin",
      "h3_walks.compact.bin",
      "h3_walks_buses.compact.bin",
      "timetable.compact.bin",
      "timetable_buses.compact.bin",
    ]);
  });

  it.each([
    ["damaged", damaged(TIMETABLE.compact)],
    ["cut short", fromHex(TIMETABLE.compact).slice(0, 90)],
    ["missing", undefined],
  ])("uses the original when the compact copy is %s", async (_, bytes) => {
    const { found, fetchImpl } = serve({
      ...published(),
      "timetable.compact.bin": bytes,
    });
    const { timetableBytes } = await loadRemoteSnapshots(
      "https://r2.test/latest",
      fetchImpl,
    );
    expect(timetableBytes).toEqual(fromHex(TIMETABLE.original));
    expect(found).toContain("timetable.bin");
  });

  it("never pairs an old timetable with new delays", async () => {
    const files = { ...published(), "delays.bin": damaged(DELAYS.original) };
    const old = await loadRemoteSnapshots(
      "https://r2.test/latest",
      serve(files).fetchImpl,
    );
    expect(old.delaysBytes).toEqual(fromHex(DELAYS.original));
    await expect(
      loadRemoteSnapshots(
        "https://r2.test/latest",
        serve({ ...files, "delays.compact.bin": undefined }).fetchImpl,
      ),
    ).rejects.toThrow(/delays\.bin doesn't match its manifest/);
  });

  it("refuses files that don't match the manifest", async () => {
    const files = {
      ...published(),
      "timetable.compact.bin": damaged(TIMETABLE.compact),
      "timetable.bin": damaged(TIMETABLE.original),
      "h3_walks_buses.compact.bin": undefined,
      "h3_walks_buses.bin": damaged(WALKS.original),
    };
    const { fetchImpl } = serve(files);
    await expect(
      loadRemoteSnapshots("https://r2.test/latest", fetchImpl),
    ).rejects.toThrow(/timetable\.bin doesn't match its manifest/);
    await expect(
      loadRemoteBusSnapshots(
        "https://r2.test/latest",
        fetchImpl,
        parseSnapshotManifest(manifest),
      ),
    ).rejects.toThrow(/h3_walks_buses\.bin doesn't match its manifest/);
  });

  it("ignores compact copies left behind by an older manifest", async () => {
    const { compactFiles: _, ...older } = manifest;
    const { fetchImpl } = serve({
      ...published(),
      "manifest.json": new TextEncoder().encode(JSON.stringify(older)),
      "timetable.bin": damaged(TIMETABLE.original),
    });
    const { timetableBytes } = await loadRemoteSnapshots(
      "https://r2.test/latest",
      fetchImpl,
    );
    expect(timetableBytes).toEqual(damaged(TIMETABLE.original));
  });

  it("uses the originals on a page that can't check them", async () => {
    vi.stubGlobal("crypto", {});
    const { found, fetchImpl } = serve(published());
    await loadRemoteSnapshots("https://r2.test/latest", fetchImpl);
    expect(found).toContain("timetable.bin");
  });

  describe("in the worker, with its own loaders", () => {
    const encode = (value: object) =>
      new TextEncoder().encode(JSON.stringify(value));
    const withBuses = { ...manifest, hasBuses: true };
    const router = {
      num_stops: () => 3,
      num_hexes: () => 3,
      stop_name: (stop: number) => `Stop ${stop}`,
      load_cycles: () => undefined,
      has_cycles: () => true,
    };
    /** Start the worker, and return the messages that it posts. */
    async function start(fetchImpl: typeof fetch) {
      vi.stubGlobal("fetch", fetchImpl);
      const messages: WorkerResponse[] = [];
      const handler = createRouterWorkerHandler({
        postMessage: (message) => messages.push(message),
        importWasm: async () => ({
          default: async () => undefined,
          WasmRouter: { from_snapshots: () => router as never },
        }),
      });
      await handler({
        type: "INIT",
        requestId: 1,
        config: { snapshotBaseUrl: "https://r2.test/latest" },
      });
      return messages;
    }

    it("downloads only the compact copies of the bus files", async () => {
      const { found, fetchImpl } = serve({
        ...published(),
        "manifest.json": encode(withBuses),
      });
      const messages = await start(fetchImpl);
      await vi.waitFor(() =>
        expect(messages).toContainEqual({ type: "BUSES_READY", available: true }),
      );
      expect(found.filter((name) => name.includes("buses")).sort()).toEqual([
        "h3_walks_buses.compact.bin",
        "timetable_buses.compact.bin",
      ]);
    });

    it.each([
      ["loads a fresh manifest when the cached one is too old", true, "wasm"],
      ["gives up after one more try", false, "demo"],
    ])("%s", async (_, freshMatches, engineSource) => {
      const old = encode({
        ...manifest,
        compactFiles: {
          ...manifest.compactFiles,
          "timetable.bin": { sha256: "0".repeat(64), steps: [] },
        },
      });
      const cached = serve({ ...published(), "manifest.json": old });
      const fresh = serve(
        freshMatches ? published() : { ...published(), "manifest.json": old },
      );
      const messages = await start((url, init) =>
        (init?.cache === "reload" ? fresh : cached).fetchImpl(url, init),
      );
      expect(messages[0]).toMatchObject({ type: "INIT_READY", engineSource });
      const loads = [...cached.found, ...fresh.found];
      expect(loads.filter((name) => name === "manifest.json")).toHaveLength(2);
    });
  });
});
