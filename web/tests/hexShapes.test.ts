import maplibregl, { type Map as MapLibreMap } from "maplibre-gl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HEX_COLOUR_KEYS, type HexFeatureProperties } from "../src/map/hexLayer";
import { HexShapes } from "../src/map/hexShapes";
import { HexTiles } from "../src/map/hexTiles";
import type { HexTileRequest } from "../src/map/hexTileWorker";

type NewAreas = Extract<HexTileRequest, { corners: Float64Array }>;

const { addAreas } = vi.hoisted(() => ({
  addAreas: vi.fn<(areas: NewAreas) => void>(),
}));
vi.mock("maplibre-gl", () => ({ default: { addProtocol: vi.fn() } }));
// Run the real worker's code here, as Node has no workers like a browser's.
vi.mock("../src/map/hexTileWorker?worker&inline", async () => {
  vi.stubGlobal("self", globalThis);
  await import("../src/map/hexTileWorker");
  const answer = globalThis.onmessage as unknown as (event: object) => void;
  return {
    default: class {
      postMessage(data: HexTileRequest, ports: Transferable[]) {
        if ("corners" in data) addAreas(data);
        answer({ data, ports });
      }
    },
  };
});

// In the order of the map data, which is sorted.
const [A, B, C] = ["89194ad14d3ffff", "89194ad32c7ffff", "89194e699c3ffff"];

const area = (
  h3Index: string,
  figures: Partial<HexFeatureProperties> = {},
): HexFeatureProperties => ({
  h3Index,
  activeMins: 40,
  reachable: true,
  withinBudget: true,
  withinAreaLimits: true,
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
  let lost: boolean;
  let tilesLoaded: boolean;
  let onRender: (() => void)[];

  /** Read what the map would colour each loaded shape with. */
  const drawn = () =>
    Object.fromEntries(
      addAreas.mock.calls
        .flatMap(([{ h3Indexes }]) => h3Indexes)
        .map((h3Index, id) => [h3Index, values.get(id)]),
    );
  const render = () => onRender.splice(0).forEach((listener) => listener());
  const triggerRepaint = vi.fn(render);
  const colours = (hex: HexFeatureProperties) =>
    Object.fromEntries(HEX_COLOUR_KEYS.map((key) => [key, hex[key] ?? null]));
  const NOTHING = Object.fromEntries(HEX_COLOUR_KEYS.map((key) => [key, null]));

  beforeEach(() => {
    addAreas.mockClear();
    refreshTiles.mockClear();
    values = new Map();
    setFeatureState.mockReset();
    setFeatureState.mockImplementation(({ id }, state) => {
      values.set(id, { ...values.get(id), ...state });
    });
    lost = false;
    tilesLoaded = true;
    onRender = [];
    const getSource = () => {
      if (lost) throw new Error("no style");
      return {};
    };
    const map = {
      getSource,
      setFeatureState,
      refreshTiles,
      triggerRepaint,
      isSourceLoaded: () => tilesLoaded,
      once: (_: "render", listener: () => void) => onRender.push(listener),
    };
    shapes = new HexShapes(map as unknown as MapLibreMap, "areas");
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

  it("sends only the values that changed, and no shapes", () => {
    shapes.update([area(A), area(B)]);
    refreshTiles.mockClear();
    setFeatureState.mockClear();
    shapes.update([area(A), area(B)]);
    expect(setFeatureState).not.toHaveBeenCalled();

    shapes.update([area(A), area(B, { reachable: false, p50Mins: 1 })]);
    expect(setFeatureState.mock.calls).toEqual([
      [{ source: "areas", sourceLayer: "hexes", id: 1 }, { reachable: false }],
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
    const back = area(B, { withinBudget: false, activeMins: -1 });
    shapes.update([back]);
    expect(drawn()).toEqual({ [A]: NOTHING, [B]: colours(back) });
    expect(refreshTiles).toHaveBeenCalledTimes(1);
  });

  it("leaves the last aspect alone once no colour reads it", () => {
    shapes.update([area(A, { aspect: 12 })]);
    setFeatureState.mockClear();
    shapes.update([area(A, { aspect: undefined })]);
    expect(setFeatureState).not.toHaveBeenCalled();
    // Send it again, as the map cannot say which figure it still has.
    shapes.update([area(A, { aspect: 12 })]);
    expect(setFeatureState).toHaveBeenCalledTimes(1);
    expect(drawn()).toEqual({ [A]: colours(area(A, { aspect: 12 })) });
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
