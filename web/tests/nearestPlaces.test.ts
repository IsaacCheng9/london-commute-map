import { describe, expect, it, vi } from "vitest";
import { loadNearestPlaces } from "../src/worker/nearestPlaces";
import type { RemoteSnapshotBundle } from "../src/worker/snapshotClient";

const AREAS = ["89194ad14d3ffff", "89194e699c3ffff"];
const NEIGHBOURHOOD = new TextEncoder().encode("neighbourhood");

/** Build places.bin with two areas, as etl's serialize_places does. */
async function buildPlaces(
  columns: Record<number, [number, number]>,
  version = 2,
): Promise<Uint8Array> {
  const names = ["Hyde Park", "", "Caf\u00e9 School"].flatMap((name) => {
    const text = new TextEncoder().encode(name);
    return [text.length, ...text];
  });
  // Two areas have 2 bytes each in every column, and version 1 has 14.
  const places = 48 + 4 * (version === 1 ? 14 : 15);
  const bytes = new Uint8Array(places + 27 + names.length);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("LCMP"));
  view.setUint16(4, version, true);
  view.setUint32(8, 2, true);
  view.setUint32(12, 3, true);
  const digest = await crypto.subtle.digest("SHA-256", NEIGHBOURHOOD);
  bytes.set(new Uint8Array(digest), 16);
  for (const [column, indexes] of Object.entries(columns)) {
    indexes.forEach((place, row) =>
      view.setUint16(48 + 4 * Number(column) + 2 * row, place, true),
    );
  }
  [5150000, 5160000, 5170000, -12345, 0, 6789].forEach((value, i) =>
    view.setInt32(places + 4 * i, value, true),
  );
  bytes[places + 26] = 3 + 4 * 1; // An Outstanding primary school.
  bytes.set(names, places + 27);
  return bytes;
}

/** Copy the file with one byte changed. */
function change(bytes: Uint8Array, at: number, value: number): Uint8Array {
  const copy = bytes.slice();
  copy[at] = value;
  return copy;
}

const bundle = (placesSha256?: string) =>
  ({
    manifest: { placesSha256 },
    neighbourhood: { hexH3Indices: AREAS },
    neighbourhoodBytes: NEIGHBOURHOOD,
  }) as unknown as RemoteSnapshotBundle;

/** Serve the file compressed, and give a snapshot whose manifest matches it. */
async function publish(bytes: Uint8Array) {
  const stream = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  const packed = await new Response(stream).arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", packed));
  const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0"));
  return {
    snapshots: bundle(sha256.join("")),
    fetchImpl: vi.fn(async (_url: unknown) => new Response(packed)),
  };
}

describe("loadNearestPlaces", async () => {
  const bytes = await buildPlaces({
    0: [1, 2],
    2: [2, 0],
    7: [0, 3],
    14: [2, 0],
  });

  it("names each area's own places, and leaves out the ones it lacks", async () => {
    const { snapshots, fetchImpl } = await publish(bytes);
    const lookup = await loadNearestPlaces("https://x.test/v1/", snapshots, fetchImpl);
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://x.test/v1/places.bin");
    expect(lookup(AREAS[0]!)).toEqual({
      park: { name: "Hyde Park", lat: 51.5, lng: -0.12345 },
      gym: { name: "", lat: 51.6, lng: 0 },
      convenience: { name: "", lat: 51.6, lng: 0 },
    });
    expect(lookup(AREAS[1]!)).toEqual({
      park: { name: "", lat: 51.6, lng: 0 },
      good_secondary: {
        name: "Caf\u00e9 School",
        lat: 51.7,
        lng: 0.06789,
        phase: "Primary",
        rating: "outstanding",
      },
    });
    expect(lookup("89194ad32c7ffff")).toEqual({});
  });

  it("reads names from before convenience stores were added", async () => {
    const old = await buildPlaces({ 0: [1, 2], 13: [0, 3] }, 1);
    const { snapshots, fetchImpl } = await publish(old);
    const lookup = await loadNearestPlaces("https://x.test", snapshots, fetchImpl);
    expect(lookup(AREAS[0]!)).toEqual({
      park: { name: "Hyde Park", lat: 51.5, lng: -0.12345 },
    });
    expect(Object.keys(lookup(AREAS[1]!))).toEqual(["park", "expected_secondary"]);
  });

  it.each([
    ["names for another neighbourhood.bin", change(bytes, 16, bytes[16]! ^ 1)],
    ["a cut-off file", bytes.subarray(0, bytes.length - 1)],
    ["extra bytes", new Uint8Array([...bytes, 0])],
    ["an unknown version", change(bytes, 4, 3)],
    ["a newer file that says it is older", change(bytes, 4, 1)],
    ["an empty file", new Uint8Array()],
  ])("ignores %s", async (_name, bad) => {
    const { snapshots, fetchImpl } = await publish(bad);
    const lookup = await loadNearestPlaces("https://x.test", snapshots, fetchImpl);
    expect(lookup(AREAS[0]!)).toEqual({});
  });

  it("ignores another build's names, even if its walking times are the same", async () => {
    const { fetchImpl } = await publish(bytes);
    // Change a letter of a school's name, as when it is renamed.
    const { snapshots } = await publish(change(bytes, bytes.length - 1, 76));
    const lookup = await loadNearestPlaces("https://x.test", snapshots, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(lookup(AREAS[0]!)).toEqual({});
  });

  it("asks for nothing when the snapshot has no names", async () => {
    const { fetchImpl } = await publish(bytes);
    const lookup = await loadNearestPlaces("https://x.test", bundle(), fetchImpl);
    expect(lookup(AREAS[0]!)).toEqual({});
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports a failed download, so that it can be tried again", async () => {
    const fetchImpl = async () => new Response(null, { status: 503 });
    await expect(
      loadNearestPlaces("https://x.test", bundle("0f".repeat(32)), fetchImpl),
    ).rejects.toThrow("503");
  });

  it("gives up on a stalled download, so that it can be tried again", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = () => new Promise<Response>(() => {});
      const failed = expect(
        loadNearestPlaces("https://x.test", bundle("0f".repeat(32)), fetchImpl),
      ).rejects.toThrow("Timed out");
      await vi.advanceTimersByTimeAsync(20_000);
      await failed;
    } finally {
      vi.useRealTimers();
    }
  });
});
