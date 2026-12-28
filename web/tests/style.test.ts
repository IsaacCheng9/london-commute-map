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
