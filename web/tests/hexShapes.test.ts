import {
  cellToLatLng,
  directedEdgeToBoundary,
  getDirectedEdgeDestination,
  gridDisk,
  originToDirectedEdges,
} from "h3-js";
import maplibregl, { type Map as MapLibreMap } from "maplibre-gl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getHexColourKeys,
  HEX_COLOUR_KEYS,
  type HexFeatureProperties,
} from "../src/map/hexLayer";
import { HexShapes } from "../src/map/hexShapes";
import type { HexTileRequest } from "../src/map/hexTileWorker";

type NewAreas = Extract<HexTileRequest, { corners: Float64Array }>;

const { addAreas } = vi.hoisted(() => ({
  addAreas: vi.fn<(areas: NewAreas) => void>(),
}));
vi.mock("maplibre-gl", () => ({ default: { addProtocol: vi.fn() } }));
// Run the real worker's code here, as Node has no workers like a browser's.
vi.mock("../src/map/hexTileWorker?worker&inline", () => ({
  default: class {
    postMessage(data: HexTileRequest, ports: Transferable[]) {
      if (typeof data === "object" && "corners" in data) addAreas(data);
      (globalThis.onmessage as unknown as (event: object) => void)({
        data,
        ports,
      });
    }
  },
}));

// In the order of the map data, which is sorted.
const [A, B, C] = ["89194ad14d3ffff", "89194ad32c7ffff", "89194e699c3ffff"];

const area = (
  h3Index: string,
  figures: Partial<HexFeatureProperties> = {},
): HexFeatureProperties => ({
  h3Index,
  activeMins: 40,
  fits: true,
  scheduledMins: 30,
  p50Mins: 35,
  p90Mins: 40,
  fragilityMins: 10,
  medianRentGbp: 1500,
  rentBedrooms: "1bed",
  totalGbp: 0,
  totalUpTo: false,
  medianPriceKGbp: 400,
  crimeRatePer1k: 0,
  aspect: -1,
  ...figures,
});

describe("HexShapes", () => {
  const refreshTiles = vi.fn();
  const setData = vi.fn<(data: { coordinates: number[][][] }) => void>();
  const setFeatureState = vi.fn();
  let values: Map<number, Record<string, unknown>>;
  let shapes: HexShapes;
  let hasSource: boolean;
  let lost: boolean;
  let tilesLoaded: boolean;
  let onRender: (() => void)[];
  let HexTiles: typeof import("../src/map/hexTiles").HexTiles;

  /** Read what the map would colour each loaded shape with. */
  const drawn = () =>
    Object.fromEntries(
      addAreas.mock.calls
        .flatMap(([{ h3Indexes }]) => h3Indexes)
        .map((h3Index, id) => [h3Index, values.get(id)]),
    );
  const render = () => onRender.splice(0).forEach((listener) => listener());
  const triggerRepaint = vi.fn(render);
  // The commute colours, which the map starts on, read only these figures.
  const COLOUR_KEYS = getHexColourKeys("commute");
  const colours = (hex: HexFeatureProperties) =>
    Object.fromEntries(COLOUR_KEYS.map((key) => [key, hex[key] ?? null]));
  const NOTHING = Object.fromEntries(COLOUR_KEYS.map((key) => [key, null]));

  beforeEach(async () => {
    // Load the worker afresh, as it keeps every area that it was sent.
    vi.resetModules();
    vi.stubGlobal("self", globalThis);
    ({ HexTiles } = await import("../src/map/hexTiles"));
    await import("../src/map/hexTileWorker");
    addAreas.mockClear();
    refreshTiles.mockClear();
    setData.mockClear();
    values = new Map();
    setFeatureState.mockReset();
    setFeatureState.mockImplementation(({ id }, state) => {
      values.set(id, { ...values.get(id), ...state });
    });
    hasSource = true;
    lost = false;
    tilesLoaded = true;
    onRender = [];
    const getSource = () => {
      if (lost) throw new Error("no style");
      return hasSource ? { setData } : undefined;
    };
    const map = {
      getSource,
      setFeatureState,
      refreshTiles,
      triggerRepaint,
      isSourceLoaded: () => tilesLoaded,
      once: (_: "render", listener: () => void) => onRender.push(listener),
    };
    shapes = new HexShapes(map as unknown as MapLibreMap, "areas", "line");
  });

  it("sends closed [lng, lat] shapes, then has the map ask for its tiles", () => {
    shapes.update([area(A), area(B)]);
    expect(refreshTiles).toHaveBeenCalledOnce();
    const [{ h3Indexes, corners }] = addAreas.mock.lastCall!;
    expect(h3Indexes).toEqual([A, B]);
    expect(corners).toHaveLength(28);
    for (const start of [0, 14]) {
      const ring = [...corners.slice(start, start + 14)];
      expect(ring.slice(0, 2)).toEqual(ring.slice(12));
      for (let i = 0; i < 14; i += 2) {
        expect(Math.abs(ring[i]!)).toBeLessThan(1.5);
        expect(Math.abs(ring[i + 1]! - 51.5)).toBeLessThan(1);
      }
    }
  });

  it("answers the map with the tile at the place it asks for", async () => {
    shapes.update([area(A)]);
    const [protocol, getTile] = vi.mocked(maplibregl.addProtocol).mock
      .lastCall!;
    const make = vi.spyOn(HexTiles.prototype, "make");
    const { data } = await getTile(
      { url: `${protocol}://10/511/340` },
      new AbortController(),
    );
    // No spare room is sent along with it.
    expect(data.buffer.byteLength).toBe(data.byteLength);
    expect(make).toHaveBeenCalledExactlyOnceWith(10, 511, 340);
    expect(data).toEqual(make.mock.results[0]!.value);
    make.mockRestore();
  });

  it("asks for tiles after a frame, as choosing an area holds them until then", () => {
    triggerRepaint.mockImplementationOnce(() => {});
    shapes.update([area(A)]);
    expect(refreshTiles).not.toHaveBeenCalled();
    render();
    expect(refreshTiles).toHaveBeenCalledExactlyOnceWith("areas");
  });

  it("waits for tiles on their way before adding areas", () => {
    shapes.update([area(A)]);
    tilesLoaded = false;
    shapes.update([area(A), area(B)]);
    shapes.update([area(A), area(B), area(C)]);
    render();
    expect(refreshTiles).toHaveBeenCalledOnce();
    tilesLoaded = true;
    render();
    expect(refreshTiles).toHaveBeenCalledTimes(2);
    expect(Object.keys(drawn())).toEqual([A, B, C]);
    expect(drawn()[C]).toEqual(colours(area(C)));
  });

  it("sends the same calls as the old per-area diff would, on random figures", () => {
    // A fixed seed, so a failure here is reproducible.
    let seed = 0x9e3779b9;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
    const figures = () => ({
      activeMins: pick([-1, 0, 1, 40]),
      fits: rand() < 0.5,
      fragilityMins: pick([0, 1, 10]),
      medianRentGbp: pick([0, 1500, 1501]),
      totalGbp: pick([-1, 0, 5]),
      crimeRatePer1k: pick([0, 3, 7]),
      aspect: rand() < 0.25 ? undefined : pick([-1, 0, 1]),
    });
    // Exercise every key and compare against the original array-based diff.
    shapes.setColourKeys(HEX_COLOUR_KEYS);
    const sent = new Map<string, Record<string, unknown>>();
    const oldCalls = (
      now: ReadonlyMap<string, HexFeatureProperties>,
      ids: ReadonlyMap<string, number>,
    ) => {
      const calls: [unknown, unknown][] = [];
      for (const [h3Index, id] of ids) {
        const was = sent.get(h3Index);
        const is = now.get(h3Index);
        const changed = HEX_COLOUR_KEYS.filter(
          (key) =>
            (was?.[key] ?? null) !== (is?.[key] ?? null) &&
            !(is && is[key] === undefined),
        );
        if (changed.length === 0) continue;
        const update = Object.fromEntries(
          changed.map((key) => [key, is?.[key] ?? null]),
        );
        sent.set(h3Index, { ...was, ...update });
        calls.push([{ source: "areas", sourceLayer: "hexes", id }, update]);
      }
      return calls;
    };
    const pool = gridDisk(A, 4);
    const ids = new Map<string, number>();
    const expected: [unknown, unknown][] = [];
    for (let round = 0; round < 40; round++) {
      const hexes = pool
        .filter(() => rand() < 0.7)
        .map((h3Index) => area(h3Index, figures()));
      for (const { h3Index } of hexes)
        if (!ids.has(h3Index)) ids.set(h3Index, ids.size);
      const shown = new Map(hexes.map((hex) => [hex.h3Index, hex]));
      expected.push(...oldCalls(shown, ids));
      shapes.update(hexes);
    }
    expect(setFeatureState.mock.calls.length).toBeGreaterThan(100); // that the random data moved.
    expect(setFeatureState.mock.calls).toEqual(expected);
  });

  it("sends only the values that changed, and no shapes", () => {
    shapes.update([area(A), area(B)]);
    refreshTiles.mockClear();
    setFeatureState.mockClear();
    shapes.update([area(A), area(B)]);
    expect(setFeatureState).not.toHaveBeenCalled();

    shapes.update([area(A), area(B, { fits: false, p50Mins: 1 })]);
    expect(setFeatureState.mock.calls).toEqual([
      [{ source: "areas", sourceLayer: "hexes", id: 1 }, { fits: false }],
    ]);
    expect(refreshTiles).not.toHaveBeenCalled();
    expect(shapes.get(B)?.p50Mins).toBe(1);
  });

  it("leaves no value on an area that has gone, and draws it afresh later", () => {
    shapes.update([area(A), area(B)]);
    shapes.update([area(A)]);
    expect(drawn()).toEqual({ [A]: colours(area(A)), [B]: NOTHING });
    expect(shapes.get(B)).toBeUndefined();

    shapes.update([]);
    const back = area(B, { fits: false, activeMins: -1 });
    shapes.update([back]);
    expect(drawn()).toEqual({ [A]: NOTHING, [B]: colours(back) });
    expect(refreshTiles).toHaveBeenCalledTimes(1);
  });

  it("sends late figures only when a colour reads them, and only once", () => {
    shapes.update([area(A), area(B)]);
    setFeatureState.mockClear();
    // The extras that arrive late fill in crime for every area at once.
    shapes.update([
      area(A, { crimeRatePer1k: 24 }),
      area(B, { crimeRatePer1k: 5, fits: false }),
    ]);
    // Only the limit goes, not the crime of all the areas, as no colour has it.
    expect(setFeatureState.mock.calls).toEqual([
      [{ source: "areas", sourceLayer: "hexes", id: 1 }, { fits: false }],
    ]);
    // The crime goes when the colours start reading it, and not again after.
    setFeatureState.mockClear();
    shapes.setColourKeys(getHexColourKeys("crime"));
    expect(setFeatureState.mock.calls.map(([, state]) => state)).toEqual([
      { crimeRatePer1k: 24 },
      { crimeRatePer1k: 5 },
    ]);
    setFeatureState.mockClear();
    shapes.setColourKeys(getHexColourKeys("commute"));
    shapes.setColourKeys(getHexColourKeys("crime"));
    expect(setFeatureState).not.toHaveBeenCalled();
  });

  it("leaves the last aspect alone once no colour reads it", () => {
    const aspectKeys = getHexColourKeys("air");
    shapes.setColourKeys(aspectKeys);
    shapes.update([area(A, { aspect: 12 })]);
    setFeatureState.mockClear();
    shapes.setColourKeys(getHexColourKeys("commute"));
    shapes.update([area(A, { aspect: undefined })]);
    expect(setFeatureState).not.toHaveBeenCalled();
    // The map still has 12, so reading the aspect again sends nothing.
    shapes.setColourKeys(aspectKeys);
    expect(setFeatureState).not.toHaveBeenCalled();
    // A figure the map has not got goes as soon as a colour reads it.
    shapes.update([area(A, { aspect: 20 })]);
    expect(setFeatureState.mock.calls).toEqual([
      [{ source: "areas", sourceLayer: "hexes", id: 0 }, { aspect: 20 }],
    ]);
  });

  it("defers setColourKeys while the source is absent and sends once it exists", () => {
    shapes.update([area(A, { crimeRatePer1k: 24 })]);
    setFeatureState.mockClear();
    hasSource = false;
    expect(() =>
      shapes.setColourKeys(getHexColourKeys("crime")),
    ).not.toThrow();
    expect(setFeatureState).not.toHaveBeenCalled();

    hasSource = true;
    shapes.update([area(A, { crimeRatePer1k: 24 })]);
    expect(setFeatureState.mock.calls).toEqual([
      [{ source: "areas", sourceLayer: "hexes", id: 0 }, { crimeRatePer1k: 24 }],
    ]);
    expect(drawn()[A]).toEqual({
      ...colours(area(A)),
      crimeRatePer1k: 24,
    });
  });

  it("sends falsy and sentinel overlay figures (0 and -1) when colours start reading them", () => {
    shapes.update([
      area(A, { crimeRatePer1k: 0, totalGbp: -1 }),
      area(B, { crimeRatePer1k: 0, totalGbp: 0 }),
    ]);
    setFeatureState.mockClear();

    shapes.setColourKeys(getHexColourKeys("crime"));
    expect(setFeatureState.mock.calls.map(([, state]) => state)).toEqual([
      { crimeRatePer1k: 0 },
      { crimeRatePer1k: 0 },
    ]);

    setFeatureState.mockClear();
    shapes.setColourKeys(getHexColourKeys("total"));
    expect(setFeatureState.mock.calls.map(([, state]) => state)).toEqual([
      { totalGbp: -1 },
      { totalGbp: 0 },
    ]);

    setFeatureState.mockClear();
    shapes.setColourKeys(getHexColourKeys("crime"));
    shapes.setColourKeys(getHexColourKeys("total"));
    expect(setFeatureState).not.toHaveBeenCalled();
  });

  it("re-sends a previously visited overlay figure after context restore", () => {
    shapes.setColourKeys(getHexColourKeys("crime"));
    shapes.update([area(A, { crimeRatePer1k: 24 })]);
    shapes.setColourKeys(getHexColourKeys("commute"));

    values.clear();
    setFeatureState.mockClear();
    shapes.restore();
    expect(setFeatureState.mock.calls).toEqual([
      [
        { source: "areas", sourceLayer: "hexes", id: 0 },
        { activeMins: 40, fits: true },
      ],
    ]);

    setFeatureState.mockClear();
    shapes.setColourKeys(getHexColourKeys("crime"));
    expect(setFeatureState.mock.calls).toEqual([
      [
        { source: "areas", sourceLayer: "hexes", id: 0 },
        { crimeRatePer1k: 24 },
      ],
    ]);
    expect(drawn()[A]).toEqual({
      activeMins: 40,
      fits: true,
      crimeRatePer1k: 24,
    });
  });

  it("handles removing an area in commute after crime was sent, then re-adding and switching back", () => {
    shapes.setColourKeys(getHexColourKeys("crime"));
    shapes.update([
      area(A, { crimeRatePer1k: 24 }),
      area(B, { crimeRatePer1k: 12 }),
    ]);
    shapes.setColourKeys(getHexColourKeys("commute"));

    // Remove both areas while in commute mode.
    shapes.update([]);
    // Re-add A with a new crime figure while in commute; B stays removed.
    setFeatureState.mockClear();
    shapes.update([area(A, { crimeRatePer1k: 31 })]);
    expect(setFeatureState.mock.calls).toEqual([
      [
        { source: "areas", sourceLayer: "hexes", id: 0 },
        { activeMins: 40, fits: true },
      ],
    ]);

    // Switching back to crime updates A and blanks the stale crime on removed B.
    setFeatureState.mockClear();
    shapes.setColourKeys(getHexColourKeys("crime"));
    expect(setFeatureState.mock.calls).toEqual([
      [
        { source: "areas", sourceLayer: "hexes", id: 0 },
        { crimeRatePer1k: 31 },
      ],
      [
        { source: "areas", sourceLayer: "hexes", id: 1 },
        { crimeRatePer1k: null },
      ],
    ]);

    // Re-adding B while in crime sends all three keys, including its crime figure.
    setFeatureState.mockClear();
    shapes.update([
      area(A, { crimeRatePer1k: 31 }),
      area(B, { crimeRatePer1k: 12 }),
    ]);
    expect(setFeatureState.mock.calls).toEqual([
      [
        { source: "areas", sourceLayer: "hexes", id: 1 },
        { activeMins: 40, fits: true, crimeRatePer1k: 12 },
      ],
    ]);
  });

  it("loads only the areas that are new, after those already there", () => {
    shapes.update([area(A), area(C)]);
    shapes.update([area(A), area(B, { activeMins: 7 }), area(C)]);
    expect(refreshTiles).toHaveBeenCalledTimes(2);
    expect(addAreas.mock.lastCall![0].h3Indexes).toEqual([B]);
    expect(drawn()[B]?.activeMins).toBe(7);

    shapes.update([area(C)]);
    shapes.update([area(A), area(B)]);
    expect(refreshTiles).toHaveBeenCalledTimes(2);
  });

  describe("the line round the areas that fit", () => {
    const all = gridDisk(A, 6).sort();
    const hexes = (fitting: readonly string[]) =>
      all.map((h3Index) => area(h3Index, { fits: fitting.includes(h3Index) }));
    /** Say where each line's middle is, to about 10 cm. */
    const middles = (lines: readonly number[][][]) =>
      lines
        .map(([from, to]) =>
          [0, 1].map((n) => ((from![n]! + to![n]!) / 2).toFixed(6)).join(),
        )
        .sort();
    const line = () => middles(setData.mock.lastCall?.[0].coordinates ?? []);
    /** Find each side that an area shares with one that doesn't fit. */
    const expected = (fitting: readonly string[]) =>
      middles(
        fitting
          .flatMap(originToDirectedEdges)
          .filter((edge) => !fitting.includes(getDirectedEdgeDestination(edge)))
          .map((edge) => directedEdgeToBoundary(edge, true)),
      );

    it("surrounds them exactly, with holes and the edge of the map", async () => {
      const ring = gridDisk(A, 2).filter((h3Index) => h3Index !== A);
      const east = all.filter((h3Index) => cellToLatLng(h3Index)[1] > -0.11);
      const fitting = [...new Set([...ring, ...east, all[0]!])];
      shapes.update(hexes(fitting), true);
      await vi.waitFor(() => expect(line()).toEqual(expected(fitting)));
      expect(line().length).toBeGreaterThan(30);
    });

    it("ends on the latest areas, and goes once no line is due", async () => {
      const steps = [1, 2, 3].map((size) => gridDisk(A, size));
      for (const step of steps) shapes.update(hexes(step), true);
      await vi.waitFor(() => expect(line()).toEqual(expected(steps[2]!)));
      for (const step of steps) shapes.update(hexes(step), true);
      shapes.update(hexes(steps[0]!));
      await vi.waitFor(() => expect(line()).toEqual([]));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(line()).toEqual([]);
    });

    it("ignores an older line that arrives after a newer one", async () => {
      const answers: MessagePort[] = [];
      vi.stubGlobal("onmessage", ({ data, ports }: MessageEvent) => {
        if ("outlined" in data) answers.push(ports[0]!);
      });
      shapes.update(hexes([A]), true);
      shapes.update(hexes([]), true);
      answers[1]!.postMessage([]);
      await vi.waitFor(() => expect(setData).toHaveBeenCalledOnce());
      answers[0]!.postMessage([[[0, 51], [0, 52]]]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(setData).toHaveBeenCalledOnce();
    });

    it("waits for the shapes of areas that came later", async () => {
      shapes.update(hexes([A]).slice(0, 60), true);
      tilesLoaded = false;
      const fitting = all.slice(50, 80);
      await vi.waitFor(() => expect(line()).toHaveLength(6));
      shapes.update(hexes(fitting), true);
      // The worker doesn't know all of them yet, so the old line must stay.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(setData).toHaveBeenCalledOnce();
      tilesLoaded = true;
      render();
      await vi.waitFor(() => expect(line()).toEqual(expected(fitting)));
    });

    it("draws the latest line after the drawing context is lost", async () => {
      shapes.update(hexes([A]), true);
      await vi.waitFor(() => expect(line()).toEqual(expected([A])));
      lost = true;
      const latest = gridDisk(A, 1);
      expect(() => shapes.update(hexes(latest), true)).toThrow("no style");
      lost = false;
      shapes.restore();
      await vi.waitFor(() => expect(line()).toEqual(expected(latest)));
    });

    it("asks for nothing until a line is due", async () => {
      const outline = vi.spyOn(HexTiles.prototype, "outline");
      shapes.update(hexes([A]));
      shapes.update(hexes([B]));
      expect(outline).not.toHaveBeenCalled();
      expect(setData).not.toHaveBeenCalled();
      outline.mockRestore();
    });
  });

  it("sends every value again after the drawing context is lost", () => {
    shapes.update([area(A), area(B)]);
    shapes.update([area(A)]);
    values.clear();
    shapes.restore();
    // The worker still has the shapes.
    expect(refreshTiles).toHaveBeenCalledTimes(1);
    expect(drawn()).toEqual({ [A]: colours(area(A)), [B]: undefined });
  });

  it("loads shapes that were due while the drawing context was lost", () => {
    shapes.update([area(B)]);
    lost = true;
    const latest = [area(A), area(B, { activeMins: 7 })];
    expect(() => shapes.update(latest)).toThrow("no style");
    lost = false;
    shapes.restore();
    expect(drawn()).toEqual({
      [A]: colours(latest[0]!),
      [B]: colours(latest[1]!),
    });
  });
});
