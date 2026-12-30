// @vitest-environment jsdom
import { cellToLatLng } from "h3-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FLATS_STORAGE_KEY,
  FlatStore,
  MAX_COMPARED_FLATS,
  MAX_FLATS,
  OLD_RENTS_STORAGE_KEY,
  createFlat,
  parseLink,
  parseRent,
  parseSize,
  type Flat,
} from "../src/state/flats";
import { LondonDemoEngine } from "../src/worker/demoEngine";

const engine = new LondonDemoEngine();
const hexA = engine.getStationHex("clapham_junction")!;
const hexB = engine.getStationHex("stratford")!;
const hexC = engine.getStationHex("canary_wharf")!;

afterEach(() => localStorage.clear());

/** Build a flat in the middle of an area. */
function flatIn(h3Index: string, changes: Partial<Flat> = {}): Flat {
  const [lat, lng] = cellToLatLng(h3Index);
  return {
    ...createFlat({ lat, lng, label: "Flat" }, 1),
    rentGbp: 1650,
    ...changes,
  };
}

const store = (flats: readonly unknown[]) =>
  localStorage.setItem(FLATS_STORAGE_KEY, JSON.stringify({ flats }));
const stored = (): Flat[] =>
  JSON.parse(localStorage.getItem(FLATS_STORAGE_KEY) ?? '{"flats":[]}').flats;

function blockStorage(...methods: ("getItem" | "setItem" | "removeItem")[]) {
  for (const method of methods) {
    vi.spyOn(Storage.prototype, method).mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
  }
}

describe("flat storage", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reads rents strictly", () => {
    for (const [text, gbp] of [
      ["", null],
      ["\u00a31,650", 1650],
      ["1650.50", 1650.5],
      ["100", 100],
      ["20,000", 20000],
      ["99.99", undefined],
      ["0", undefined],
      ["1.65", undefined],
      ["20001", undefined],
      ["1650 pcm", undefined],
      ["-1650", undefined],
    ] as const) {
      expect(parseRent(text), text).toBe(gbp);
    }
  });

  it("refuses sizes that must be in the other unit", () => {
    expect(parseSize("", "sqm")).toBeNull();
    expect(parseSize("45.5", "sqm")).toBe(45.5);
    expect(parseSize("490", "sqft")).toBe(490);
    expect(parseSize("490", "sqm")).toBeUndefined();
    expect(parseSize("45", "sqft")).toBeUndefined();
    expect(parseSize("big", "sqm")).toBeUndefined();
  });

  it("accepts web links only", () => {
    for (const [text, link] of [
      ["", null],
      [" https://a.co.uk/x?y=1#z ", "https://a.co.uk/x?y=1#z"],
      ["http://a.co.uk", "http://a.co.uk/"],
      ["www.a.co.uk/p/1", "https://www.a.co.uk/p/1"],
      ["javascript:alert(1)", undefined],
      ["JaVaScRiPt:alert(1)//a.co.uk", undefined],
      ["data:text/html,hi", undefined],
      ["file:///etc/passwd", undefined],
      ["a nice flat", undefined],
      [`https://a.co.uk/${"x".repeat(2000)}`, undefined],
    ] as const) {
      expect(parseLink(text), text).toBe(link);
    }
  });

  it("ignores malformed flats and drops malformed extras", () => {
    const good = flatIn(hexA, { notes: "Line 1\nLine 2", size: 45 });
    store([
      good,
      null,
      7,
      { ...good, id: "" },
      { ...good, id: "x", rentGbp: "1650" },
      { ...good, id: "y", lat: null },
      { ...good, id: "z", name: " \u202e " },
      {
        ...good,
        id: "extras",
        link: "javascript:alert(1)",
        bedrooms: 9,
        size: 4500,
        sizeUnit: "acres",
        notes: "a\u0000b\u202ec",
        savedAt: "now",
      },
    ]);
    expect(new FlatStore().flats).toEqual([
      good,
      {
        ...good,
        id: "extras",
        link: null,
        bedrooms: null,
        size: null,
        notes: "a b c",
        savedAt: 0,
      },
    ]);
    for (const bad of ["{", "null", "7", "[1]", '{"flats":7}']) {
      localStorage.setItem(FLATS_STORAGE_KEY, bad);
      expect(new FlatStore().flats, bad).toEqual([]);
    }
  });

  it("moves every old rent over once, and keeps them if it can't", () => {
    const old = JSON.stringify({ [hexA]: 1650, [hexB]: 1700.5, bad: 1, [hexC]: 5 });
    localStorage.setItem(OLD_RENTS_STORAGE_KEY, old);
    blockStorage("setItem");
    expect(new FlatStore().flats).toHaveLength(2);
    expect(localStorage.getItem(OLD_RENTS_STORAGE_KEY)).toBe(old);
    vi.restoreAllMocks();

    const { flats } = new FlatStore();
    expect(
      flats.map(({ name, rentGbp, bedrooms, compared }) => [
        name,
        rentGbp,
        bedrooms,
        compared,
      ]),
    ).toEqual([
      ["Listing 1", 1650, null, true],
      ["Listing 2", 1700.5, null, true],
    ]);
    expect(localStorage.getItem(OLD_RENTS_STORAGE_KEY)).toBeNull();

    // A tab still running the old page can write them again.
    const edited = new FlatStore();
    edited.put({ ...flats[0]!, name: "Mine", rentGbp: 1600 });
    localStorage.setItem(OLD_RENTS_STORAGE_KEY, old);
    expect(new FlatStore().flats.map(({ name }) => name)).toEqual([
      "Mine",
      "Listing 2",
    ]);
  });

  it("keeps the newest flats in a full comparison", () => {
    const flats = new FlatStore();
    for (let i = 0; i <= MAX_COMPARED_FLATS; i += 1) {
      flats.put(flatIn(hexA, { id: `${i}` }));
    }
    expect(flats.compared.map(({ id }) => id)).toEqual(["1", "2", "3", "4", "5"]);
    // Choosing the oldest again makes room for it.
    flats.compare(["0"], true);
    expect(flats.compared.map(({ id }) => id)).toEqual(["0", "2", "3", "4", "5"]);
    expect(stored()).toHaveLength(6);
  });

  it("adds to what another tab saved", () => {
    const [one, two] = [new FlatStore(), new FlatStore()];
    one.put(flatIn(hexA, { id: "a" }));
    two.put(flatIn(hexB, { id: "b" }));
    expect(stored().map(({ id }) => id)).toEqual(["a", "b"]);
    one.remove("a");
    expect(stored().map(({ id }) => id)).toEqual(["b"]);
  });

  it("says when storage is full and loses nothing until a reload", () => {
    const flats = new FlatStore();
    flats.put(flatIn(hexA, { id: "a" }));
    blockStorage("setItem");
    expect(flats.put(flatIn(hexB, { id: "b" }))).toBe(false);
    expect(flats.saved).toBe(false);
    flats.refresh();
    expect(flats.flats.map(({ id }) => id)).toEqual(["a", "b"]);
    vi.restoreAllMocks();
    expect(flats.put(flatIn(hexB, { id: "c" }))).toBe(true);
    expect(stored().map(({ id }) => id)).toEqual(["a", "b", "c"]);
  });

  it("loads a file back, keeping the newest copy of each flat", () => {
    const flats = new FlatStore();
    flats.put(flatIn(hexA, { id: "a", notes: "Old" }));
    flats.put(flatIn(hexB, { id: "b" }));
    const file = flats.toFile();
    localStorage.clear();
    const empty = new FlatStore();
    expect(empty.addFile(file)).toBe("Loaded 2 flats, 2 of them new.");
    expect(empty.flats).toEqual(flats.flats);

    const later = { ...empty.flats[0]!, notes: "New", savedAt: Date.now() + 9 };
    store([later]);
    const newer = new FlatStore();
    expect(newer.addFile(file)).toBe("Loaded 2 flats, 1 of them new.");
    expect(newer.flats[0]!.notes).toBe("New");

    for (const bad of ["", "{", "[]", '{"flats":[{}]}']) {
      expect(newer.addFile(bad)).toContain("No saved flats");
    }
    const many = Array.from({ length: MAX_FLATS }, (_, i) =>
      flatIn(hexA, { id: `many-${i}` }),
    );
    expect(newer.addFile(JSON.stringify({ flats: many }))).toContain(
      "more than 50 flats",
    );
    expect(newer.flats).toHaveLength(2);
  });
});
