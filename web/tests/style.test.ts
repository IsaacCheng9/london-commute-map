import { expect, it, vi } from "vitest";
import { resolveBasemapStyle } from "../src/map/style";

vi.mock("maplibre-gl", () => ({ default: {} }));

it("uses attributed demo tiles unless a PMTiles archive is configured", () => {
  expect(resolveBasemapStyle(" ").sources.osm).toMatchObject({
    type: "raster",
    tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
    attribution: expect.stringContaining("https://www.openstreetmap.org/copyright"),
  });
  const url = "https://tiles.example.test/london.pmtiles";
  for (const source of [url, "pmtiles://" + url]) {
    expect(resolveBasemapStyle(source).sources.protomaps).toMatchObject({
      type: "vector", url: "pmtiles://" + url,
    });
  }
});

it("filters PMTiles layers by the Protomaps v4 schema", () => {
  const { layers } = resolveBasemapStyle("https://tiles.example.test/v4.pmtiles");
  const filters = Object.fromEntries(
    layers.flatMap((layer) =>
      "filter" in layer && layer.filter ? [[layer.id, layer.filter]] : [],
    ),
  );
  expect(filters).toEqual({
    earth: ["==", "$type", "Polygon"],
    "landuse-parks": [
      "in", "kind",
      "park", "wood", "forest", "grass", "grassland", "meadow", "nature_reserve",
    ],
    water: ["==", "$type", "Polygon"],
    "roads-minor": ["==", "kind", "minor_road"],
    "roads-major": ["in", "kind", "highway", "major_road"],
    railways: ["==", "kind", "rail"],
  });
});
