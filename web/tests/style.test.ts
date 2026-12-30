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

it.each([".mobile-search-slot .search-input", ".time-row__select"])(
  "keeps the phone text size of %s at 16px so iOS does not zoom on focus",
  async (selector) => {
    // Vitest stubs CSS imports, so read the file. The variable keeps
    // TypeScript from needing Node types.
    const nodeFsModule = "node:fs";
    const { readFileSync } = (await import(nodeFsModule)) as {
      readFileSync(path: string, encoding: "utf8"): string;
    };
    const css = readFileSync("src/styles.css", "utf8");
    // Phone overrides are indented inside their media query.
    const rule = css.split(`\n  ${selector} {`)[1]?.split("}")[0];
    expect(rule).toContain("font-size: 1rem;");
  },
);
