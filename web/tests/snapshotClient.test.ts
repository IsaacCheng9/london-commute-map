import { latLngToCell } from "h3-js";
import { describe, expect, it } from "vitest";
import {
  SNAPSHOT_FORMAT_VERSION,
  SNAPSHOT_HEADER_BYTES,
  encodeH3WalksBinary,
  encodeRentsBinary,
  loadRemoteSnapshots,
  parseH3WalksBinary,
  parseRentsBinary,
  parseSnapshotHeader,
  type SnapshotMagic,
} from "../src/worker/snapshotClient";

function makeHeaderOnlyBuffer(
  magic: SnapshotMagic,
  version = SNAPSHOT_FORMAT_VERSION,
  recordCount = 0,
): Uint8Array {
  const buf = new ArrayBuffer(SNAPSHOT_HEADER_BYTES);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  for (let i = 0; i < 4; i += 1) {
    bytes[i] = magic.charCodeAt(i);
  }
  view.setUint16(4, version, true);
  view.setUint16(6, 0, true);
  view.setUint32(8, recordCount, true);
  view.setUint32(12, 0, true);
  return bytes;
}

describe("snapshotClient", () => {
  const kingsCrossHex = latLngToCell(51.5308, -0.1238, 9);
  const hatfieldHex = latLngToCell(51.764, -0.2165, 9);

  it("round-trips LCMR (rents.bin) v1 binary headers and records", () => {
    const encoded = encodeRentsBinary([
      {
        h3Index: kingsCrossHex,
        medianRentGbp: 2780,
        medianPriceKGbp: 760,
        rentBandCode: 4,
      },
      {
        h3Index: hatfieldHex,
        medianRentGbp: 1320,
        medianPriceKGbp: 365,
        rentBandCode: 1,
      },
    ]);

    const parsed = parseRentsBinary(encoded);
    expect(parsed.header.magic).toBe("LCMR");
    expect(parsed.header.version).toBe(1);
    expect(parsed.header.recordCount).toBe(2);
    expect(parsed.records).toEqual([
      {
        h3Index: kingsCrossHex,
        medianRentGbp: 2780,
        medianPriceKGbp: 760,
        rentBandCode: 4,
      },
      {
        h3Index: hatfieldHex,
        medianRentGbp: 1320,
        medianPriceKGbp: 365,
        rentBandCode: 1,
      },
    ]);
  });

  it("round-trips LCMW (h3_walks.bin) v1 binary headers and records", () => {
    const encoded = encodeH3WalksBinary([
      { h3Index: kingsCrossHex, stopIdx: 12, walkSecs: 180 },
      { h3Index: hatfieldHex, stopIdx: 420, walkSecs: 420 },
    ]);

    const parsed = parseH3WalksBinary(encoded);
    expect(parsed.header.magic).toBe("LCMW");
    expect(parsed.header.version).toBe(1);
    expect(parsed.header.recordCount).toBe(2);
    expect(parsed.records).toEqual([
      { h3Index: kingsCrossHex, stopIdx: 12, walkSecs: 180 },
      { h3Index: hatfieldHex, stopIdx: 420, walkSecs: 420 },
    ]);
  });

  it("validates LCMT and LCMD headers and rejects malformed snapshots", () => {
    const lcmt = makeHeaderOnlyBuffer("LCMT", 1, 900);
    const lcmd = makeHeaderOnlyBuffer("LCMD", 1, 350);

    expect(parseSnapshotHeader(lcmt, "LCMT").recordCount).toBe(900);
    expect(parseSnapshotHeader(lcmd, "LCMD").recordCount).toBe(350);

    expect(() => parseSnapshotHeader(lcmt, "LCMD")).toThrow(/mismatch/i);
    expect(() =>
      parseSnapshotHeader(makeHeaderOnlyBuffer("LCMR", 2, 0), "LCMR"),
    ).toThrow(/version/i);
    expect(() => parseSnapshotHeader(new Uint8Array(8))).toThrow(/too short/i);

    const truncatedWalks = makeHeaderOnlyBuffer("LCMW", 1, 5);
    expect(() => parseH3WalksBinary(truncatedWalks)).toThrow(/truncated/i);

    const truncatedRents = makeHeaderOnlyBuffer("LCMR", 1, 3);
    expect(() => parseRentsBinary(truncatedRents)).toThrow(/truncated/i);
  });

  it("loads and validates all four remote R2 snapshot assets together", async () => {
    const assets: Record<string, Uint8Array> = {
      "https://r2.example.test/v1/timetable.bin": makeHeaderOnlyBuffer(
        "LCMT",
        1,
        10,
      ),
      "https://r2.example.test/v1/delays.bin": makeHeaderOnlyBuffer(
        "LCMD",
        1,
        5,
      ),
      "https://r2.example.test/v1/h3_walks.bin": encodeH3WalksBinary([
        { h3Index: hatfieldHex, stopIdx: 7, walkSecs: 240 },
      ]),
      "https://r2.example.test/v1/rents.bin": encodeRentsBinary([
        {
          h3Index: hatfieldHex,
          medianRentGbp: 1320,
          medianPriceKGbp: 365,
          rentBandCode: 1,
        },
      ]),
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      const data = assets[url];
      if (!data) {
        return new Response(null, { status: 404 });
      }
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      return new Response(copy.buffer, { status: 200 });
    };

    const bundle = await loadRemoteSnapshots(
      "https://r2.example.test/v1/",
      mockFetch,
    );

    expect(bundle.walks.records.length).toBe(1);
    expect(bundle.rents.records.length).toBe(1);
    expect(bundle.walks.records[0]?.walkSecs).toBe(240);
    expect(bundle.rents.records[0]?.medianRentGbp).toBe(1320);
  });
});
