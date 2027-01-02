import { VectorTile } from "@mapbox/vector-tile";
import {
  cellToBoundary,
  cellToLatLng,
  directedEdgeToBoundary,
  getDirectedEdgeDestination,
  gridDisk,
  originToDirectedEdges,
} from "h3-js";
import maplibregl, { type Map as MapLibreMap } from "maplibre-gl";
import Pbf from "pbf";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildHexProperties,
  createLazyHexProperties,
  getHexColourKeys,
  HEX_COLOUR_KEYS,
  type BuildHexPropertiesOptions,
  type HexFeatureProperties,
} from "../src/map/hexLayer";
import type { HexCommuteCell } from "../src/worker/types";
import { HexShapes } from "../src/map/hexShapes";
import {
  FIT_LINE_PROTOCOL,
  FIT_LINE_TILE_LAYER,
  HEX_TILES_PROTOCOL,
  projectMercatorX,
  projectMercatorY,
} from "../src/map/hexTiles";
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
  const setFeatureState = vi.fn();
  let values: Map<number, Record<string, unknown>>;
  let shapes: HexShapes;
  let hasSource: boolean;
  let lost: boolean;
  let tilesLoaded: boolean;
  let lineTilesLoaded: boolean;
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
  const protocolHandler = (name: string) =>
    [...vi.mocked(maplibregl.addProtocol).mock.calls]
      .reverse()
      .find(([protocol]) => protocol === name)![1];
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
    values = new Map();
    setFeatureState.mockReset();
    setFeatureState.mockImplementation(({ id }, state) => {
      values.set(id, { ...values.get(id), ...state });
    });
    hasSource = true;
    lost = false;
    tilesLoaded = true;
    lineTilesLoaded = true;
    onRender = [];
    const getSource = () => {
      if (lost) throw new Error("no style");
      return hasSource ? {} : undefined;
    };
    const map = {
      getSource,
      setFeatureState,
      refreshTiles,
      triggerRepaint,
      isSourceLoaded: (id: string) =>
        id === "line" ? lineTilesLoaded : tilesLoaded,
      once: (_: "render", listener: () => void) => onRender.push(listener),
    };
    shapes = new HexShapes(map as unknown as MapLibreMap, "areas", "line");
  });

  it("sends closed [lng, lat] shapes, then has the map ask for its tiles", () => {
    shapes.update([area(A), area(B)]);
    expect(refreshTiles).toHaveBeenCalledExactlyOnceWith("areas");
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

  it("looks up shown areas by integer feature ID and returns their boundaries", () => {
    shapes.update([area(A, { activeMins: 15 }), area(B, { activeMins: 25 })]);
    expect(shapes.getById(0)?.h3Index).toBe(A);
    expect(shapes.getById(0)?.activeMins).toBe(15);
    expect(shapes.getById(1)?.h3Index).toBe(B);
    expect(shapes.getById(2)).toBeUndefined();
    expect(shapes.getBoundary(A)).toEqual(cellToBoundary(A, true));
    expect(shapes.getBoundary(C)).toBeUndefined();

    shapes.update([area(A, { activeMins: 15 })]);
    expect(shapes.getById(1)).toBeUndefined();
    expect(shapes.getBoundary(B)).toBeUndefined();
  });

  it("answers the map with the tile at the place it asks for", async () => {
    shapes.update([area(A)]);
    const getTile = protocolHandler(HEX_TILES_PROTOCOL);
    const origMake = HexTiles.prototype.make;
    let madeCopy: Uint8Array | undefined;
    const make = vi
      .spyOn(HexTiles.prototype, "make")
      .mockImplementation(function (
        this: InstanceType<typeof HexTiles>,
        z,
        x,
        y,
      ) {
        const res = origMake.call(this, z, x, y);
        madeCopy = res.slice();
        return res;
      });
    const { data } = await getTile(
      { url: `${HEX_TILES_PROTOCOL}://10/511/340` },
      new AbortController(),
    );
    // No spare room is sent along with it.
    expect(data.buffer.byteLength).toBe(data.byteLength);
    expect(make).toHaveBeenCalledExactlyOnceWith(10, 511, 340);
    expect(data).toEqual(madeCopy);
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
    expect(setFeatureState.mock.calls.length).toBeGreaterThan(100);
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
    shapes.update([
      area(A, { crimeRatePer1k: 24 }),
      area(B, { crimeRatePer1k: 5, fits: false }),
    ]);
    expect(setFeatureState.mock.calls).toEqual([
      [{ source: "areas", sourceLayer: "hexes", id: 1 }, { fits: false }],
    ]);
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
    shapes.setColourKeys(aspectKeys);
    expect(setFeatureState).not.toHaveBeenCalled();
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

    shapes.update([]);
    setFeatureState.mockClear();
    shapes.update([area(A, { crimeRatePer1k: 31 })]);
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
        { crimeRatePer1k: 31 },
      ],
      [
        { source: "areas", sourceLayer: "hexes", id: 1 },
        { crimeRatePer1k: null },
      ],
    ]);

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

  describe("the fit-line vector tile layer", () => {
    const all = gridDisk(A, 6).sort();
    const hexes = (fitting: readonly string[]) =>
      all.map((h3Index) => area(h3Index, { fits: fitting.includes(h3Index) }));
    const [centerLat, centerLng] = cellToLatLng(A);
    const tileZ = 10;
    const tileX = Math.floor(projectMercatorX(centerLng) * 2 ** tileZ);
    const tileY = Math.floor(projectMercatorY(centerLat) * 2 ** tileZ);
    const EXTENT = 8192;

    const tileEdges = async (): Promise<string[]> => {
      const getTile = protocolHandler(FIT_LINE_PROTOCOL);
      const { data } = await getTile(
        { url: `${FIT_LINE_PROTOCOL}://${tileZ}/${tileX}/${tileY}` },
        new AbortController(),
      );
      expect(data.buffer.byteLength).toBe(data.byteLength);
      const layer = new VectorTile(new Pbf(data)).layers[FIT_LINE_TILE_LAYER];
      if (!layer) return [];
      const edges: string[] = [];
      for (let i = 0; i < layer.length; i++) {
        for (const line of layer.feature(i).loadGeometry()) {
          for (let j = 1; j < line.length; j++) {
            const p0 = line[j - 1]!;
            const p1 = line[j]!;
            edges.push(
              [
                `${Math.min(p0.x, p1.x)},${Math.min(p0.y, p1.y)}`,
                `${Math.max(p0.x, p1.x)},${Math.max(p0.y, p1.y)}`,
              ].join(":"),
            );
          }
        }
      }
      return edges.sort();
    };

    const expected = (fitting: readonly string[]): string[] => {
      const z2 = 2 ** tileZ;
      return fitting
        .flatMap(originToDirectedEdges)
        .filter((edge) => !fitting.includes(getDirectedEdgeDestination(edge)))
        .map((edge) => {
          const [[lng0, lat0], [lng1, lat1]] = directedEdgeToBoundary(edge, true) as [
            [number, number],
            [number, number],
          ];
          const x0 = Math.round(EXTENT * (projectMercatorX(lng0) * z2 - tileX));
          const y0 = Math.round(EXTENT * (projectMercatorY(lat0) * z2 - tileY));
          const x1 = Math.round(EXTENT * (projectMercatorX(lng1) * z2 - tileX));
          const y1 = Math.round(EXTENT * (projectMercatorY(lat1) * z2 - tileY));
          return [
            `${Math.min(x0, x1)},${Math.min(y0, y1)}`,
            `${Math.max(x0, x1)},${Math.max(y0, y1)}`,
          ].join(":");
        })
        .sort();
    };

    it("surrounds fitting areas exactly, with holes and the edge of the map", async () => {
      const ring = gridDisk(A, 2).filter((h3Index) => h3Index !== A);
      const east = all.filter((h3Index) => cellToLatLng(h3Index)[1] > -0.11);
      const fitting = [...new Set([...ring, ...east, all[0]!])];
      shapes.update(hexes(fitting), true);
      expect(refreshTiles).toHaveBeenCalledWith("line");
      expect(await tileEdges()).toEqual(expected(fitting));
      expect((await tileEdges()).length).toBeGreaterThan(30);
    });

    it("ends on the latest areas, and clears once no line is due", async () => {
      const steps = [1, 2, 3].map((size) => gridDisk(A, size));
      for (const step of steps) shapes.update(hexes(step), true);
      expect(await tileEdges()).toEqual(expected(steps[2]!));
      shapes.update(hexes(steps[0]!), false);
      expect(await tileEdges()).toEqual([]);
    });

    it("skips refreshing fit-line tiles when outlined areas are unchanged", () => {
      const setOutline = vi.spyOn(HexTiles.prototype, "setOutline");
      shapes.update(hexes([A]), true);
      expect(setOutline).toHaveBeenCalledTimes(1);
      refreshTiles.mockClear();
      setOutline.mockClear();

      // Changing another figure without changing which areas fit does not redraw fit-line.
      shapes.update(
        all.map((h3Index) =>
          area(h3Index, { fits: h3Index === A, p50Mins: 12 }),
        ),
        true,
      );
      expect(setOutline).not.toHaveBeenCalled();
      expect(refreshTiles).not.toHaveBeenCalled();
      setOutline.mockRestore();
    });

    it("waits for shapes and in-flight fit-line tiles before refreshing", async () => {
      shapes.update(hexes([A]).slice(0, 60), true);
      expect(await tileEdges()).toHaveLength(6);
      refreshTiles.mockClear();

      // Wait while new hex shapes are still loading.
      tilesLoaded = false;
      const fitting = all.slice(50, 80);
      shapes.update(hexes(fitting), true);
      expect(refreshTiles).not.toHaveBeenCalled();

      // Hold off fit-line refresh while fit-line tiles are in flight too.
      tilesLoaded = true;
      lineTilesLoaded = false;
      render();
      expect(refreshTiles).toHaveBeenCalledExactlyOnceWith("areas");
      expect(await tileEdges()).toHaveLength(6);

      lineTilesLoaded = true;
      render();
      expect(refreshTiles).toHaveBeenLastCalledWith("line");
      expect(await tileEdges()).toEqual(expected(fitting));
    });

    it("draws the latest line after the drawing context is lost", async () => {
      shapes.update(hexes([A]), true);
      expect(await tileEdges()).toEqual(expected([A]));
      lost = true;
      const latest = gridDisk(A, 1);
      expect(() => shapes.update(hexes(latest), true)).toThrow("no style");
      lost = false;
      shapes.restore();
      expect(await tileEdges()).toEqual(expected(latest));
    });

    it("asks for nothing until a line is due", () => {
      const setOutline = vi.spyOn(HexTiles.prototype, "setOutline");
      shapes.update(hexes([A]));
      shapes.update(hexes([B]));
      expect(setOutline).not.toHaveBeenCalled();
      expect(refreshTiles).not.toHaveBeenCalledWith("line");
      setOutline.mockRestore();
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

  it("matches eager feature-state updates and lookups when fed lazy hex properties", () => {
    const pool = gridDisk(A, 3).sort();
    const mkCell = (
      h3Index: string,
      p90Mins: number | null,
      rent: number,
      crime: number,
    ): HexCommuteCell => ({
      h3Index,
      scheduledMins: p90Mins === null ? null : Math.max(0, p90Mins - 6),
      p50Mins: p90Mins === null ? null : Math.max(0, p90Mins - 3),
      p90Mins,
      medianRentGbp: rent,
      medianRent1BedGbp: rent,
      medianPriceKGbp: 450,
      crimeRatePer1k: crime,
      nearestStationName: "Station",
      nearestStationMins: 4,
    });
    // First load a subset (simulating rail-only), then append remaining hexes
    // out of sorted H3 order (simulating buses arriving), then pass a fresh
    // sorted cells array (simulating workplace/day switch).
    const railCells = pool
      .filter((_, i) => i % 2 === 0)
      .map((h3, i) => mkCell(h3, 20 + (i % 50), 1400 + i * 20, 40 + i));
    const allCells = pool.map((h3, i) =>
      mkCell(h3, i % 7 === 0 ? null : 20 + (i % 50), 1400 + i * 20, 40 + i),
    );
    const nextDayCells = pool.map((h3, i) =>
      mkCell(h3, i % 7 === 0 ? null : 25 + (i % 45), 1400 + i * 20, 40 + i),
    );

    const baseOpts: BuildHexPropertiesOptions = {
      mode: "p90",
      maxCutoffMins: 60,
      maxRentGbp: 4000,
    };

    shapes.update(createLazyHexProperties(railCells, baseOpts), false);
    shapes.update(createLazyHexProperties(allCells, baseOpts), false);
    setFeatureState.mockClear();

    // Slider tick on the exact same cells reference: only changed fits update.
    const sliderOpts: BuildHexPropertiesOptions = {
      ...baseOpts,
      maxCutoffMins: 40,
    };
    shapes.update(createLazyHexProperties(allCells, sliderOpts), true);
    const expectedAfterSlider = buildHexProperties(allCells, sliderOpts);
    for (const hex of expectedAfterSlider) {
      expect(shapes.get(hex.h3Index)).toEqual(hex);
      expect(drawn()[hex.h3Index]).toEqual({
        activeMins: hex.activeMins,
        fits: hex.fits,
      });
    }
    expect(
      setFeatureState.mock.calls.every(
        ([, state]) => Object.keys(state).join(",") === "fits",
      ),
    ).toBe(true);

    // Workplace/day switch with a fresh cells array in the same sorted order.
    shapes.update(createLazyHexProperties(nextDayCells, sliderOpts), true);
    const expectedNextDay = buildHexProperties(nextDayCells, sliderOpts);
    for (const hex of expectedNextDay) {
      expect(shapes.get(hex.h3Index)).toEqual(hex);
      expect(drawn()[hex.h3Index]).toEqual({
        activeMins: hex.activeMins,
        fits: hex.fits,
      });
    }

    // Switch to aspect overlay, then back to commute, verifying lazy aspect diff.
    shapes.setColourKeys(getHexColourKeys("quiet"));
    const aspectOpts: BuildHexPropertiesOptions = {
      ...sliderOpts,
      readAspect: (h3) => (h3 === A ? -1 : 55),
    };
    shapes.update(createLazyHexProperties(nextDayCells, aspectOpts), true);
    expect(drawn()[A]).toMatchObject({ aspect: -1 });
    expect(drawn()[pool.find((h) => h !== A)!]).toMatchObject({ aspect: 55 });

    // Restore after context loss replays latest values from the lazy source.
    values.clear();
    shapes.restore();
    expect(drawn()[A]).toMatchObject({ aspect: -1 });
  });

  it("clears and restores disappeared hexes from lazy sources in commute and non-commute overlays", () => {
    const cells: HexCommuteCell[] = [
      {
        h3Index: A,
        scheduledMins: 20,
        p50Mins: 23,
        p90Mins: 28,
        medianRentGbp: 1900,
        medianRent1BedGbp: 1600,
        medianPriceKGbp: 450,
        crimeRatePer1k: 45,
        nearestStationName: "Station A",
        nearestStationMins: 4,
      },
      {
        h3Index: B,
        scheduledMins: 32,
        p50Mins: 36,
        p90Mins: 44,
        medianRentGbp: 2100,
        medianRent1BedGbp: 1850,
        medianPriceKGbp: 500,
        crimeRatePer1k: 72,
        nearestStationName: "Station B",
        nearestStationMins: 5,
      },
      {
        h3Index: C,
        scheduledMins: null,
        p50Mins: null,
        p90Mins: null,
        medianRentGbp: 1700,
        medianRent1BedGbp: 1450,
        medianPriceKGbp: 410,
        crimeRatePer1k: 95,
        nearestStationName: "Station C",
        nearestStationMins: 6,
      },
    ];
    const opts: BuildHexPropertiesOptions = {
      mode: "p90",
      maxCutoffMins: 40,
      maxRentGbp: 4000,
      maxCrimePer1k: 80,
      hasCrime: true,
    };
    const expectedAll = buildHexProperties(cells, opts);

    // Commute overlay: shrink [A, B, C] -> [A], then restore [A, B, C].
    shapes.update(createLazyHexProperties(cells, opts), true);
    for (const hex of expectedAll) {
      expect(drawn()[hex.h3Index]).toEqual({
        activeMins: hex.activeMins,
        fits: hex.fits,
      });
    }

    setFeatureState.mockClear();
    shapes.update(createLazyHexProperties([cells[0]!], opts), true);
    expect(setFeatureState.mock.calls).toEqual([
      [
        { source: "areas", sourceLayer: "hexes", id: 1 },
        { activeMins: null, fits: null },
      ],
      [
        { source: "areas", sourceLayer: "hexes", id: 2 },
        { activeMins: null, fits: null },
      ],
    ]);
    expect(drawn()[B]).toEqual({ activeMins: null, fits: null });
    expect(drawn()[C]).toEqual({ activeMins: null, fits: null });
    expect(shapes.get(B)).toBeUndefined();
    expect(shapes.get(C)).toBeUndefined();

    setFeatureState.mockClear();
    shapes.update(createLazyHexProperties(cells, opts), true);
    expect(setFeatureState.mock.calls).toEqual([
      [
        { source: "areas", sourceLayer: "hexes", id: 1 },
        {
          activeMins: expectedAll[1]!.activeMins,
          fits: expectedAll[1]!.fits,
        },
      ],
      [
        { source: "areas", sourceLayer: "hexes", id: 2 },
        {
          activeMins: expectedAll[2]!.activeMins,
          fits: expectedAll[2]!.fits,
        },
      ],
    ]);
    for (const hex of expectedAll) {
      expect(drawn()[hex.h3Index]).toEqual({
        activeMins: hex.activeMins,
        fits: hex.fits,
      });
    }

    // Non-commute overlay ("crime"): shrink [A, B, C] -> [A], then restore.
    shapes.setColourKeys(getHexColourKeys("crime"));
    for (const hex of expectedAll) {
      expect(drawn()[hex.h3Index]).toEqual({
        activeMins: hex.activeMins,
        fits: hex.fits,
        crimeRatePer1k: hex.crimeRatePer1k,
      });
    }

    setFeatureState.mockClear();
    shapes.update(createLazyHexProperties([cells[0]!], opts), true);
    expect(setFeatureState.mock.calls).toEqual([
      [
        { source: "areas", sourceLayer: "hexes", id: 1 },
        { activeMins: null, fits: null, crimeRatePer1k: null },
      ],
      [
        { source: "areas", sourceLayer: "hexes", id: 2 },
        { activeMins: null, fits: null, crimeRatePer1k: null },
      ],
    ]);
    expect(drawn()[B]).toEqual({
      activeMins: null,
      fits: null,
      crimeRatePer1k: null,
    });
    expect(drawn()[C]).toEqual({
      activeMins: null,
      fits: null,
      crimeRatePer1k: null,
    });
    expect(shapes.get(B)).toBeUndefined();

    setFeatureState.mockClear();
    shapes.update(createLazyHexProperties(cells, opts), true);
    expect(setFeatureState.mock.calls).toEqual([
      [
        { source: "areas", sourceLayer: "hexes", id: 1 },
        {
          activeMins: expectedAll[1]!.activeMins,
          fits: expectedAll[1]!.fits,
          crimeRatePer1k: expectedAll[1]!.crimeRatePer1k,
        },
      ],
      [
        { source: "areas", sourceLayer: "hexes", id: 2 },
        {
          activeMins: expectedAll[2]!.activeMins,
          fits: expectedAll[2]!.fits,
          crimeRatePer1k: expectedAll[2]!.crimeRatePer1k,
        },
      ],
    ]);
    for (const hex of expectedAll) {
      expect(drawn()[hex.h3Index]).toEqual({
        activeMins: hex.activeMins,
        fits: hex.fits,
        crimeRatePer1k: hex.crimeRatePer1k,
      });
    }
  });

  it("matches buildHexProperties across rent, total, crime, and fragility overlays on lazy sources", () => {
    const D = gridDisk(A, 1).find((h) => h !== A && h !== B && h !== C)!;
    const cells: HexCommuteCell[] = [
      {
        h3Index: A,
        scheduledMins: 20,
        p50Mins: 24,
        p90Mins: 32,
        medianRentGbp: 2200,
        medianRent1BedGbp: 1600,
        medianRent2BedGbp: 2100,
        medianRent3BedGbp: 2800,
        medianPriceKGbp: 480,
        crimeRatePer1k: 45,
        nearestStationName: "Station A",
        nearestStationMins: 4,
      },
      {
        h3Index: B,
        scheduledMins: 35,
        p50Mins: 35,
        p90Mins: 30,
        medianRentGbp: 1900,
        medianRent1BedGbp: 1500,
        medianPriceKGbp: 430,
        nearestStationName: "Station B",
        nearestStationMins: 5,
      },
      {
        h3Index: C,
        scheduledMins: null,
        p50Mins: 40,
        p90Mins: 48,
        medianRentGbp: 0,
        medianRent1BedGbp: 0,
        medianPriceKGbp: 390,
        crimeRatePer1k: 95,
        nearestStationName: "Station C",
        nearestStationMins: 6,
      },
      {
        h3Index: D,
        scheduledMins: 25,
        p50Mins: 28,
        p90Mins: null,
        medianRentGbp: 2500,
        medianRent1BedGbp: 1800,
        medianRent2BedGbp: 2400,
        medianPriceKGbp: 520,
        crimeRatePer1k: 0,
        nearestStationName: "Station D",
        nearestStationMins: 3,
      },
    ];

    const expectOverlayParity = (
      overlay: "rent" | "total" | "crime" | "fragility",
      opts: BuildHexPropertiesOptions,
      isOutlined: boolean,
    ) => {
      const keys = getHexColourKeys(overlay);
      shapes.setColourKeys(keys);
      shapes.update(createLazyHexProperties(cells, opts), isOutlined);
      const eager = buildHexProperties(cells, opts);
      for (const hex of eager) {
        expect(shapes.get(hex.h3Index)).toEqual(hex);
        const state = drawn()[hex.h3Index]!;
        const actual = Object.fromEntries(keys.map((key) => [key, state[key]]));
        const expected = Object.fromEntries(keys.map((key) => [key, hex[key]]));
        expect(actual).toEqual(expected);
      }
    };

    // Rent overlay across bedroom bands, including missing band rent.
    expectOverlayParity(
      "rent",
      {
        mode: "p90",
        maxCutoffMins: 45,
        maxRentGbp: 1700,
        rentBedrooms: "1bed",
      },
      true,
    );
    expectOverlayParity(
      "rent",
      {
        mode: "p90",
        maxCutoffMins: 45,
        maxRentGbp: 2200,
        rentBedrooms: "2bed",
      },
      false,
    );
    expectOverlayParity(
      "rent",
      {
        mode: "p90",
        maxCutoffMins: 45,
        maxRentGbp: 4000,
        rentBedrooms: "all",
      },
      false,
    );

    // Total overlay with absent areaTotals (-1) and present map (value or 0).
    expectOverlayParity(
      "total",
      {
        mode: "p90",
        maxCutoffMins: 45,
        maxRentGbp: 4000,
        areaTotals: null,
      },
      false,
    );
    expectOverlayParity(
      "total",
      {
        mode: "p90",
        maxCutoffMins: 45,
        maxRentGbp: 4000,
        areaTotals: new Map([
          [A, 2350],
          [C, 0],
        ]),
      },
      true,
    );

    // Crime overlay with defined, undefined, and zero crimeRatePer1k.
    expectOverlayParity(
      "crime",
      {
        mode: "p90",
        maxCutoffMins: 50,
        maxRentGbp: 4000,
        maxCrimePer1k: 80,
        hasCrime: true,
      },
      true,
    );

    // Fragility overlay covering positive spread, clamped 0, and null inputs.
    expectOverlayParity(
      "fragility",
      {
        mode: "p90",
        maxCutoffMins: 50,
        maxRentGbp: 4000,
      },
      false,
    );
  });
});
