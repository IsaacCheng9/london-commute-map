import { cellToLatLng } from "h3-js";
import { describe, expect, it, vi } from "vitest";
import { loadNearestPlaces } from "../src/worker/nearestPlaces";
import type { RemoteSnapshotBundle } from "../src/worker/snapshotClient";
import type { NearbyPlace } from "../src/worker/types";

const AREAS = ["89194ad14d3ffff", "89194e699c3ffff"];
const NEIGHBOURHOOD = new TextEncoder().encode("neighbourhood");

/** Build an older places.bin with two areas and one place in each column. */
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

const [LAT, LNG] = cellToLatLng(AREAS[0]!);
const METRE = 360 / (2 * Math.PI * 6_371_008.8);

/** A place some metres north of the first area, and its column numbers. */
interface TestPlace {
  readonly name: string;
  readonly metres: number;
  readonly columns: readonly number[];
  readonly detail?: number;
}

/** Build version 3 as etl's serialize_places does, with parks by position. */
async function buildLatest(
  places: readonly TestPlace[],
  parks: readonly (readonly [position: number, mins: number])[] = [],
): Promise<Uint8Array> {
  const names = places.map(({ name }) => new TextEncoder().encode(name));
  const table = 48 + 2 * 9;
  const namesAt = table + 11 * places.length;
  const length = names.reduce((sum, name) => sum + 1 + name.length, namesAt);
  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("LCMP"));
  view.setUint16(4, 3, true);
  view.setUint32(8, 2, true);
  view.setUint32(12, places.length, true);
  const digest = await crypto.subtle.digest("SHA-256", NEIGHBOURHOOD);
  bytes.set(new Uint8Array(digest), 16);
  parks.forEach(([position, mins], i) => {
    view.setUint16(48 + 2 * i, position, true);
    bytes[48 + 12 + i] = mins;
  });
  let at = namesAt;
  places.forEach(({ metres, columns, detail = 0 }, i) => {
    const lat = Math.round((LAT + metres * METRE) * 1e7);
    view.setInt32(table + 4 * i, lat, true);
    view.setInt32(table + 4 * (places.length + i), Math.round(LNG * 1e7), true);
    bytes[table + 8 * places.length + i] = detail;
    const kinds = columns.reduce((bits, column) => bits | (1 << column), 0);
    view.setUint16(table + 9 * places.length + 2 * i, kinds, true);
    bytes[at] = names[i]!.length;
    bytes.set(names[i]!, at + 1);
    at += 1 + names[i]!.length;
  });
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
    ["an unknown version", change(bytes, 4, 4)],
    ["an older file that says it is newer", change(bytes, 4, 3)],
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

  it("verifies places.bin with a precomputed neighbourhoodDigest without neighbourhoodBytes", async () => {
    const { snapshots, fetchImpl } = await publish(bytes);
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", NEIGHBOURHOOD),
    );
    const lookup = await loadNearestPlaces(
      "https://x.test/v1/",
      {
        manifest: snapshots.manifest,
        neighbourhood: snapshots.neighbourhood,
        neighbourhoodBytes: undefined,
        neighbourhoodDigest: digest,
      },
      fetchImpl,
    );
    expect(lookup(AREAS[0]!).park).toEqual({
      name: "Hyde Park",
      lat: 51.5,
      lng: -0.12345,
    });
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

  it("loads places.bin from the manifest's immutable directory and falls back to latest", async () => {
    const { snapshots, fetchImpl: baseFetch } = await publish(bytes);
    const withId = {
      ...snapshots,
      manifest: { ...snapshots.manifest, snapshotId: "2026-12-31-v8" },
    } as unknown as RemoteSnapshotBundle;
    const pinnedUrls: string[] = [];
    const pinnedFetch: typeof fetch = async (input) => {
      const url = String(input);
      pinnedUrls.push(url);
      if (url === "https://x.test/snapshots/2026-12-31-v8/places.bin") {
        return baseFetch(url);
      }
      return new Response(null, { status: 404 });
    };
    const pinnedLookup = await loadNearestPlaces(
      "https://x.test/snapshots/latest",
      withId,
      pinnedFetch,
    );
    expect(pinnedLookup(AREAS[0]!)?.park?.name).toBe("Hyde Park");
    expect(pinnedUrls).toEqual([
      "https://x.test/snapshots/2026-12-31-v8/places.bin",
    ]);

    const fallbackUrls: string[] = [];
    const fallbackFetch: typeof fetch = async (input) => {
      const url = String(input);
      fallbackUrls.push(url);
      if (url === "https://x.test/snapshots/latest/places.bin") {
        return baseFetch(url);
      }
      return new Response(null, { status: 404 });
    };
    const fallbackLookup = await loadNearestPlaces(
      "https://x.test/snapshots/latest",
      withId,
      fallbackFetch,
    );
    expect(fallbackLookup(AREAS[0]!)?.park?.name).toBe("Hyde Park");
    expect(fallbackUrls).toEqual([
      "https://x.test/snapshots/2026-12-31-v8/places.bin",
      "https://x.test/snapshots/latest/places.bin",
    ]);
  });
});

describe("the three nearest places", () => {
  const [SHOP, GYM, SCHOOL, HOSPITAL, PRIMARY, CONVENIENCE] = [1, 2, 3, 5, 6, 14];

  /** Look up the first area, and list its places as names and minutes. */
  async function look(...args: Parameters<typeof buildLatest>) {
    const { snapshots, fetchImpl } = await publish(await buildLatest(...args));
    const lookup = await loadNearestPlaces("https://x.test", snapshots, fetchImpl);
    const places = lookup(AREAS[0]!);
    const list = (key: keyof typeof places) => {
      const nearest: NearbyPlace | undefined = places[key];
      return [nearest, ...(nearest?.alternatives ?? [])].map(
        (place) => place && `${place.name} ${place.mins}`,
      );
    };
    return { places, list, lookup };
  }

  it("lists each kind's own, nearest first, with minutes on foot", async () => {
    const { places, list } = await look([
      { name: "D", metres: 3000, columns: [GYM] },
      { name: "C", metres: 1200, columns: [GYM] },
      { name: "A", metres: 300, columns: [GYM, CONVENIENCE] },
      { name: "B", metres: 600, columns: [GYM] },
    ]);
    // 75 metres a minute, on streets a quarter longer than a straight line.
    expect(list("gym")).toEqual(["A 5", "B 10", "C 20"]);
    expect(list("convenience")).toEqual(["A 5"]);
    expect(Object.keys(places)).toEqual(["gym", "convenience"]);
    expect(places.gym!.lat).toBeCloseTo(LAT + 300 * METRE, 6);
  });

  it("leaves out places over 5 km away", async () => {
    const { list } = await look([
      { name: "In", metres: 4990, columns: [SHOP] },
      { name: "Out", metres: 5010, columns: [SHOP] },
    ]);
    expect(list("shop")).toEqual(["In 83"]);
  });

  it("takes parks from the file, because only it knows their edges", async () => {
    const { list, lookup } = await look(
      [
        { name: "Wood", metres: 900, columns: [] },
        { name: "Common", metres: 400, columns: [] },
      ],
      [[2, 0], [1, 7], [0, 0], [1, 3]],
    );
    expect(list("park")).toEqual(["Common 0", "Wood 7"]);
    expect(lookup(AREAS[1]!).park).toMatchObject({ name: "Wood", mins: 3 });
    expect(lookup("89194ad32c7ffff")).toEqual({});
  });

  it("keeps the file's order for schools with one postcode", async () => {
    const school = { metres: 300, columns: [SCHOOL, PRIMARY], detail: 6 };
    const { places, list } = await look([
      { ...school, name: "The Hill Academy Primary" },
      { ...school, name: "The Hill Academy", columns: [SCHOOL], detail: 11 },
    ]);
    // They are two schools, even though one's name is in the other's.
    expect(list("good_any")).toEqual([
      "The Hill Academy Primary 5",
      "The Hill Academy 5",
    ]);
    expect(list("good_primary")).toEqual(["The Hill Academy Primary 5"]);
    expect(places.good_any!.alternatives![0]).toMatchObject({
      phase: "Secondary",
      rating: "outstanding",
    });
  });

  it.each([
    ["a shop's point and building", CONVENIENCE, "Londis", "londis", 45, 1],
    ["two shops of a chain", CONVENIENCE, "One Stop", "One Stop", 75, 2],
    ["a big shop mapped twice", SHOP, "Tesco Extra", "Tesco Extra", 120, 1],
    ["two big shops of a chain", SHOP, "Lidl", "Lidl", 250, 2],
    ["both spellings of a chain", SHOP, "M&S Food", "Marks & Spencer", 22, 1],
    ["accents and signs", GYM, "\u00c9nergie & Co", "Energie and Co", 48, 1],
    ["a hospital's entrances", HOSPITAL, "City Hospital", "City Hospital East Wing", 135, 1],
    ["two hospitals side by side", HOSPITAL, "City Hospital", "Eye Hospital", 140, 2],
    ["an unnamed shop along the street", CONVENIENCE, "Corner Shop", "", 40, 2],
    ["part of a word", GYM, "Fit", "MyFit Fitness", 10, 2],
  ])("counts %s right", async (_name, column, first, second, apart, expected) => {
    const { list } = await look([
      { name: first, metres: 300, columns: [column] },
      { name: second, metres: 300 + apart, columns: [column] },
    ]);
    const key = { [SHOP]: "shop", [GYM]: "gym", [HOSPITAL]: "hospital" } as const;
    const places = list(key[column] ?? "convenience");
    expect(places).toHaveLength(expected);
    expect(places[0]).toBe(`${first} 5`);
  });

  it("names an unnamed place after its closest named copy", async () => {
    const shop = (name: string, metres: number, columns = [CONVENIENCE]) => ({
      name,
      metres,
      columns,
    });
    // Next Door is nearer to the area's middle, but not to the unnamed shop.
    const nearest = await look([
      shop("", -2),
      shop("Next Door", 6),
      shop("Corner Shop", -8),
    ]);
    expect(nearest.list("convenience")).toEqual(["Corner Shop 0", "Next Door 0"]);

    // Look for the last one's copy too, but never in another kind.
    const { list, places } = await look([
      shop("Station Shop", 300),
      shop("", 700),
      shop("Gym", 701, [GYM]),
      shop("", 1500),
      shop("Village Shop", 1510),
    ]);
    expect(list("convenience")).toEqual(["Station Shop 5", " 12", "Village Shop 25"]);
    // It stays where the walk leads.
    const { lat } = places.convenience!.alternatives![1]!;
    expect(lat).toBeCloseTo(LAT + 1500 * METRE, 6);
  });

  it("routes opposite-bank places across Thames crossings instead of straight lines", async () => {
    const rotherhitheHex = "89194ad22cfffff";
    const places = [
      // Across the Thames in Canary Wharf (~810 m straight-line, >4.5 km via Greenwich Foot Tunnel).
      { name: "Waitrose Canary Wharf", lat: 51.5035, lng: -0.0195, columns: [SHOP] },
      // Same bank in Surrey Quays (~1.5 km straight-line).
      { name: "Tesco Surrey Quays", lat: 51.4932, lng: -0.0478, columns: [SHOP] },
      // Across the Thames in Wapping (~1.75 km straight-line, ~4.5 km via Tower Bridge).
      { name: "Wapping Gym", lat: 51.5043, lng: -0.0558, columns: [GYM] },
    ];
    const encoded = places.map(({ name }) => new TextEncoder().encode(name));
    const table = 48 + 1 * 9;
    const namesAt = table + 11 * places.length;
    const length = encoded.reduce((sum, n) => sum + 1 + n.length, namesAt);
    const bytes = new Uint8Array(length);
    const view = new DataView(bytes.buffer);
    bytes.set(new TextEncoder().encode("LCMP"));
    view.setUint16(4, 3, true);
    view.setUint32(8, 1, true);
    view.setUint32(12, places.length, true);
    const digest = await crypto.subtle.digest("SHA-256", NEIGHBOURHOOD);
    bytes.set(new Uint8Array(digest), 16);
    let at = namesAt;
    places.forEach(({ lat, lng, columns }, i) => {
      view.setInt32(table + 4 * i, Math.round(lat * 1e7), true);
      view.setInt32(table + 4 * (places.length + i), Math.round(lng * 1e7), true);
      const kinds = columns.reduce((bits, col) => bits | (1 << col), 0);
      view.setUint16(table + 9 * places.length + 2 * i, kinds, true);
      bytes[at] = encoded[i]!.length;
      bytes.set(encoded[i]!, at + 1);
      at += 1 + encoded[i]!.length;
    });
    const { snapshots, fetchImpl } = await publish(bytes);
    const lookup = await loadNearestPlaces(
      "https://x.test",
      {
        ...snapshots,
        neighbourhood: { hexH3Indices: [rotherhitheHex] },
      } as unknown as RemoteSnapshotBundle,
      fetchImpl,
    );
    const found = lookup(rotherhitheHex);
    expect(found.shop?.name).toBe("Tesco Surrey Quays");
    expect(found.shop?.mins).toBeLessThan(30);
    // Canary Wharf across the river must detour via Greenwich Foot Tunnel (>65 min).
    expect(found.shop?.alternatives?.[0]?.name).toBe("Waitrose Canary Wharf");
    expect(found.shop?.alternatives?.[0]?.mins).toBeGreaterThan(65);
    // Wapping across the river must detour via Tower Bridge (>65 min).
    expect(found.gym?.name).toBe("Wapping Gym");
    expect(found.gym?.mins).toBeGreaterThan(65);
  });
});
