import type { Map as MapLibreMap } from "maplibre-gl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HEX_COLOUR_KEYS, type HexFeatureProperties } from "../src/map/hexLayer";
import { HexShapes } from "../src/map/hexShapes";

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

interface Shape {
  readonly id: number;
  readonly properties: { readonly h3Index: string };
  readonly geometry: { readonly coordinates: [number, number][][] };
}

describe("HexShapes", () => {
  const setData = vi.fn<(data: { features: Shape[] }) => void>();
  const setFeatureState = vi.fn();
  let values: Map<number, Record<string, unknown>>;
  let shapes: HexShapes;
  let lost: boolean;

  /** Read what the map would colour each loaded shape with. */
  const drawn = () =>
    Object.fromEntries(
      setData.mock.lastCall![0].features.map(({ id, properties }) => [
        properties.h3Index,
        values.get(id),
      ]),
    );
  const colours = (hex: HexFeatureProperties) =>
    Object.fromEntries(HEX_COLOUR_KEYS.map((key) => [key, hex[key] ?? null]));
  const NOTHING = Object.fromEntries(HEX_COLOUR_KEYS.map((key) => [key, null]));

  beforeEach(() => {
    setData.mockClear();
    values = new Map();
    setFeatureState.mockReset();
    setFeatureState.mockImplementation(({ id }, state) => {
      values.set(id, { ...values.get(id), ...state });
    });
    lost = false;
    const getSource = () => {
      if (lost) throw new Error("no style");
      return { setData };
    };
    const map = { getSource, setFeatureState };
    shapes = new HexShapes(map as unknown as MapLibreMap, "hexes");
  });

  it("loads closed [lng, lat] shapes numbered from zero", () => {
    shapes.update([area(A), area(B)]);
    const { features } = setData.mock.lastCall![0];
    expect(features.map(({ id }) => id)).toEqual([0, 1]);
    for (const { geometry } of features) {
      const ring = geometry.coordinates[0]!;
      expect(ring).toHaveLength(7);
      expect(ring[0]).toEqual(ring[6]);
      for (const [lng, lat] of ring) {
        expect(Math.abs(lng)).toBeLessThan(1.5);
        expect(Math.abs(lat - 51.5)).toBeLessThan(1);
      }
    }
  });

  it("sends only the values that changed, and no shapes", () => {
    shapes.update([area(A), area(B)]);
    setData.mockClear();
    setFeatureState.mockClear();
    shapes.update([area(A), area(B)]);
    expect(setFeatureState).not.toHaveBeenCalled();

    shapes.update([area(A), area(B, { reachable: false, p50Mins: 1 })]);
    expect(setFeatureState.mock.calls).toEqual([
      [{ source: "hexes", id: 1 }, { reachable: false }],
    ]);
    expect(setData).not.toHaveBeenCalled();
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
    expect(setData).toHaveBeenCalledTimes(1);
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

  it("loads shapes once more when areas are added, keeping their numbers", () => {
    shapes.update([area(A), area(C)]);
    shapes.update([area(A), area(B, { activeMins: 7 }), area(C)]);
    expect(setData).toHaveBeenCalledTimes(2);
    const ids = setData.mock.lastCall![0].features.map(
      ({ id, properties }) => [properties.h3Index, id],
    );
    expect(ids).toEqual([[A, 0], [B, 2], [C, 1]]);
    expect(drawn()[B]?.activeMins).toBe(7);

    shapes.update([area(C)]);
    shapes.update([area(A), area(B)]);
    expect(setData).toHaveBeenCalledTimes(2);
  });

  it("sends every value again after the drawing context is lost", () => {
    shapes.update([area(A), area(B)]);
    shapes.update([area(A)]);
    values.clear();
    shapes.restore();
    // MapLibre still has the shapes, and loading them again would freeze it.
    expect(setData).toHaveBeenCalledTimes(1);
    expect(drawn()).toEqual({ [A]: colours(area(A)), [B]: undefined });
  });

  it("loads shapes that were due while the drawing context was lost", () => {
    shapes.update([area(B)]);
    lost = true;
    const latest = [area(A), area(B, { activeMins: 7 })];
    expect(() => shapes.update(latest)).toThrow("no style");
    lost = false;
    shapes.restore();
    expect(Object.keys(drawn())).toEqual([A, B]);
    expect(drawn()).toEqual({
      [A]: colours(latest[0]!),
      [B]: colours(latest[1]!),
    });
  });
});
