// @vitest-environment jsdom
import { latLngToCell } from "h3-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAreaFacts } from "../src/app/areaFacts";
import {
  PEOPLE_KEYS,
  loadPeople,
  parsePeopleBin,
  type PeopleKey,
} from "../src/app/people";
import { setState } from "../src/app/store";
import type { HexExplanation } from "../src/worker/types";

const nodeFsModule = "node:fs";
const nodePathModule = "node:path";
const nodeUrlModule = "node:url";
const nodeZlibModule = "node:zlib";
const [{ readFileSync }, { dirname, resolve }, { fileURLToPath }, { gzipSync }] =
  await Promise.all([
    import(nodeFsModule) as Promise<{ readFileSync(path: string): Uint8Array }>,
    import(nodePathModule) as Promise<{
      dirname(path: string): string;
      resolve(...segments: string[]): string;
    }>,
    import(nodeUrlModule) as Promise<{ fileURLToPath(url: string): string }>,
    import(nodeZlibModule) as Promise<{
      gzipSync(data: Uint8Array): Uint8Array;
    }>,
  ]);
const shippedFile = new Uint8Array(
  readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/app/people.bin"),
  ),
);

interface SyntheticPeople {
  readonly keys: readonly number[];
  readonly figures?: Readonly<
    Partial<
      Record<
        PeopleKey,
        {
          readonly tenths: readonly number[];
          readonly values: readonly (number | null)[];
        }
      >
    >
  >;
}

const ZERO_TENTHS = [0, 0, 0, 0, 0, 0, 0, 0, 0];

/** Encode synthetic test fixtures in LCMO v1 format. */
function encodePeopleBin(fixture: SyntheticPeople): Uint8Array<ArrayBuffer> {
  const numAreas = fixture.keys.length;
  const baseKey = numAreas > 0 ? fixture.keys[0]! : 0;
  const gapBytes: number[] = [];
  for (let i = 1; i < numAreas; i++) {
    let gap = fixture.keys[i]! - fixture.keys[i - 1]!;
    while (gap >= 0x80) {
      gapBytes.push((gap % 128) | 0x80);
      gap = Math.floor(gap / 128);
    }
    gapBytes.push(gap);
  }

  const headerSize = 83;
  const out = new Uint8Array(headerSize + gapBytes.length + 7 * numAreas);
  const view = new DataView(out.buffer);
  out.set([0x4c, 0x43, 0x4d, 0x4f], 0);
  view.setUint16(4, 1, true);
  view.setUint16(6, 0, true);
  view.setUint32(8, numAreas, true);
  view.setUint32(12, baseKey >>> 0, true);
  view.setUint32(16, Math.floor(baseKey / 0x100000000), true);

  let colOffset = headerSize + gapBytes.length;
  out.set(gapBytes, headerSize);
  for (let col = 0; col < PEOPLE_KEYS.length; col++) {
    const entry = fixture.figures?.[PEOPLE_KEYS[col]!];
    out.set(entry?.tenths ?? ZERO_TENTHS, 20 + col * 9);
    for (let row = 0; row < numAreas; row++) {
      const value = entry?.values[row] ?? null;
      out[colOffset + row] = value === null ? 0xff : value;
    }
    colOffset += numAreas;
  }
  return out;
}

const [first, second] = ["89194ad14d3ffff", "89194ad14d7ffff"];
/** Two areas, the second of which has people but too few homes. */
const SMALL = encodePeopleBin({
  keys: [0x194ad14d3, 0x194ad14d7],
  figures: {
    twenties: { tenths: [5, 6, 7, 8, 9, 10, 20, 30, 40], values: [31, 5] },
    privateRent: { tenths: [5, 6, 7, 8, 9, 10, 20, 30, 40], values: [50, null] },
  },
});
const SMALL_GZ = new Uint8Array(gzipSync(SMALL));
const answer = (body: Uint8Array<ArrayBuffer>) => new Response(body);
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  setState({ engineSource: "wasm" });
});
afterEach(() => {
  setState({ explanation: null });
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe("loadPeople", () => {
  it("compares each area's own figures with the map", async () => {
    fetchMock.mockResolvedValue(answer(SMALL_GZ));
    const lookup = await loadPeople();
    expect(lookup(first!)).toEqual({
      twenties: { value: 31, moreThanPct: 80 },
      privateRent: { value: 50, moreThanPct: 90 },
    });
  });

  it("also accepts uncompressed LCMO v1 payloads", async () => {
    fetchMock.mockResolvedValue(answer(SMALL));
    const lookup = await loadPeople();
    expect(lookup(first!)).toEqual({
      twenties: { value: 31, moreThanPct: 80 },
      privateRent: { value: 50, moreThanPct: 90 },
    });
  });

  it("rejects corrupt or truncated gzip responses", async () => {
    const cases: Uint8Array<ArrayBuffer>[] = [
      SMALL_GZ.slice(0, 8),
      new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff]),
      new Uint8Array([...SMALL_GZ, 0x00]),
      new Uint8Array(gzipSync(new TextEncoder().encode("<!doctype html>"))),
    ];
    for (const bad of cases) {
      fetchMock.mockResolvedValueOnce(answer(bad));
      await expect(loadPeople()).rejects.toThrow();
    }
  });

  it("leaves out unknown figures, unknown areas, and invalid keys", async () => {
    fetchMock.mockResolvedValue(answer(SMALL));
    const lookup = await loadPeople();
    expect(lookup(second!)).toEqual({ twenties: { value: 5, moreThanPct: 0 } });
    expect(lookup("89194ad32c7ffff")).toEqual({});
    expect(lookup("")).toEqual({});
    expect(lookup("not-an-h3-index")).toEqual({});
    expect(lookup("88194ad14d3ffff")).toEqual({});
    expect(lookup("89194ad14d3fffe")).toEqual({});
    expect(lookup("89194ad14d3zzzz")).toEqual({});
  });

  it("handles empty and wide-span 36-bit key tables", () => {
    const emptyLookup = parsePeopleBin(encodePeopleBin({ keys: [] }));
    expect(emptyLookup(first!)).toEqual({});

    // Span exceeds 32 bits, exercising the Float64Array key fallback.
    const wide = encodePeopleBin({
      keys: [0x000000001, 0x194ad14d3, 0xfffffffff],
      figures: {
        twenties: { tenths: [5, 10, 15, 20, 25, 30, 35, 40, 45], values: [12, 31, 46] },
      },
    });
    const lookup = parsePeopleBin(wide);
    expect(lookup("89000000001ffff")).toEqual({
      twenties: { value: 12, moreThanPct: 20 },
    });
    expect(lookup("89194ad14d3ffff")).toEqual({
      twenties: { value: 31, moreThanPct: 60 },
    });
    expect(lookup("89fffffffffffff")).toEqual({
      twenties: { value: 46, moreThanPct: 90 },
    });
    expect(lookup("89000000002ffff")).toEqual({});
    expect(lookup("89000000000ffff")).toEqual({});
  });

  it("rejects corrupt, truncated, trailing, and out-of-bounds payloads", () => {
    const patch = (mutate: (copy: Uint8Array, view: DataView) => void) => {
      const copy = SMALL.slice();
      mutate(copy, new DataView(copy.buffer));
      return copy;
    };

    const nonZeroEmptyBase = encodePeopleBin({ keys: [] });
    new DataView(nonZeroEmptyBase.buffer).setUint32(12, 1, true);

    const overflowKey = new Uint8Array(83 + 1 + 14);
    const overflowView = new DataView(overflowKey.buffer);
    overflowKey.set([0x4c, 0x43, 0x4d, 0x4f], 0);
    overflowView.setUint16(4, 1, true);
    overflowView.setUint32(8, 2, true);
    overflowView.setUint32(12, 0xffffffff, true);
    overflowView.setUint32(16, 0x0f, true);
    overflowKey[83] = 1;

    const trailing = new Uint8Array(SMALL.length + 1);
    trailing.set(SMALL);

    const badVarint = new Uint8Array(SMALL.length + 5);
    badVarint.set(SMALL.subarray(0, 83), 0);
    badVarint.set([0x80, 0x80, 0x80, 0x80, 0x80, 0x02], 83);
    badVarint.set(SMALL.subarray(84), 89);

    const shortAfterHeader = new Uint8Array(84);
    shortAfterHeader.set(SMALL.subarray(0, 83), 0);
    shortAfterHeader[83] = 0x80;

    const cases: Uint8Array[] = [
      new TextEncoder().encode("<!doctype html>"),
      new Uint8Array(82),
      patch((c) => c.set([0x4c, 0x43, 0x4d, 0x50], 0)),
      patch((c) => c.set([0x58, 0x58, 0x58, 0x58], 0)),
      patch((_, v) => v.setUint16(4, 2, true)),
      patch((_, v) => v.setUint16(6, 1, true)),
      patch((_, v) => v.setUint32(16, 0x10, true)),
      nonZeroEmptyBase,
      SMALL.subarray(0, SMALL.length - 1),
      shortAfterHeader,
      trailing,
      patch((c) => {
        c[83] = 0;
      }),
      badVarint,
      overflowKey,
      patch((c) => {
        c[20] = 101;
      }),
      patch((c) => {
        c[c.length - 1] = 101;
      }),
      patch((c) => {
        c[c.length - 1] = 254;
      }),
    ];
    for (const bad of cases) {
      expect(() => parsePeopleBin(bad)).toThrow();
    }

    // Multi-byte gap passes minBytes (98) but leaves only 13 of 14 value bytes.
    const multiByteGap = encodePeopleBin({
      keys: [0x194ad14d3, 0x194ad14d3 + 128],
    });
    expect(multiByteGap.byteLength).toBe(99);
    expect(() =>
      parsePeopleBin(multiByteGap.subarray(0, multiByteGap.byteLength - 1)),
    ).toThrow("Truncated people.bin figure columns");
  });

  it("reads the file the site ships", async () => {
    expect(shippedFile[0]).toBe(0x1f);
    expect(shippedFile[1]).toBe(0x8b);
    fetchMock.mockResolvedValue(new Response(shippedFile));
    const lookup = await loadPeople();
    // A university campus in Mile End, a suburb, and somewhere in between.
    const campus = lookup(latLngToCell(51.524, -0.04, 9));
    const suburb = lookup(latLngToCell(51.559, 0.2509, 9));
    expect(campus.twenties).toEqual({ value: 35, moreThanPct: 90 });
    expect(suburb.over65).toEqual({ value: 29, moreThanPct: 90 });
    const middling = lookup(latLngToCell(51.5566, -0.178, 9));
    expect(middling.over65).toEqual({ value: 18, moreThanPct: 50 });
    expect(campus.medianAge!.value).toBeLessThan(suburb.medianAge!.value);
  });
});

describe("who lives in the areas shown", () => {
  function createFacts(getTabledHexIds: () => readonly string[] = () => []) {
    const showPeople = vi.fn();
    const facts = createAreaFacts({
      workerClient: {} as never,
      times: { isCurrent: () => false },
      getTabledHexIds,
      showPlaces: () => {},
      showLastTrains: () => {},
      showBackups: () => {},
      showPeople,
    });
    return { facts, showPeople };
  }
  const open = (h3Index: string) =>
    setState({ explanation: { h3Index } as HexExplanation });

  it("downloads the file only once an area is open, and only once", async () => {
    fetchMock.mockImplementation(async () => answer(SMALL));
    const { facts, showPeople } = createFacts();
    await facts.loadNearestPlaces();
    expect(fetchMock).not.toHaveBeenCalled();

    open(first!);
    void facts.loadNearestPlaces();
    void facts.loadNearestPlaces();
    await vi.waitFor(() => expect(showPeople).toHaveBeenCalledOnce());
    expect(facts.getPeople(first!)?.twenties?.value).toBe(31);
    open(second!);
    await facts.loadNearestPlaces();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("downloads the file for a table of areas without an open area", async () => {
    fetchMock.mockImplementation(async () => answer(SMALL));
    let tabled: readonly string[] = [];
    const { facts, showPeople } = createFacts(() => tabled);
    await facts.loadNearestPlaces();
    expect(fetchMock).not.toHaveBeenCalled();

    tabled = [first!, second!];
    await facts.loadNearestPlaces();
    await vi.waitFor(() => expect(showPeople).toHaveBeenCalledOnce());
    expect(facts.getPeople(second!)?.twenties?.value).toBe(5);
  });

  it("keeps real figures out of the demo, where all others are made up", async () => {
    fetchMock.mockImplementation(async () => answer(SMALL));
    setState({ engineSource: "demo" });
    const { facts, showPeople } = createFacts();
    open(first!);
    await facts.loadNearestPlaces();
    expect(fetchMock).not.toHaveBeenCalled();

    // The map can also turn into the demo after the file arrives.
    setState({ engineSource: "wasm" });
    await facts.loadNearestPlaces();
    await vi.waitFor(() => expect(showPeople).toHaveBeenCalledOnce());
    setState({ engineSource: "demo" });
    expect(facts.getPeople(first!)).toBeUndefined();
  });

  it.each([
    ["is missing", async () => new Response(null, { status: 404 })],
    ["can't be reached", async () => Promise.reject(new TypeError("offline"))],
    ["isn't the file", async () => new Response("<!doctype html>")],
    [
      "is corrupt gzip",
      async () => new Response(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff])),
    ],
  ])("carries on when it %s, and tries again", async (_name, fail) => {
    fetchMock.mockImplementationOnce(fail);
    fetchMock.mockImplementation(async () => answer(SMALL));
    const { facts, showPeople } = createFacts();
    open(first!);
    await facts.loadNearestPlaces();
    await new Promise((resolve) => setTimeout(resolve));
    expect(facts.getPeople(first!)).toBeUndefined();
    expect(showPeople).not.toHaveBeenCalled();

    // Wait for async stream rejection to clear isLoadingPeople before retrying.
    await vi.waitFor(async () => {
      await facts.loadNearestPlaces();
      expect(showPeople).toHaveBeenCalledOnce();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(facts.getPeople(first!)?.twenties?.value).toBe(31);
  });
});
