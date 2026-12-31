import maplibregl, {
  type ExpressionSpecification,
  type StyleSpecification,
} from "maplibre-gl";
import { Protocol } from "pmtiles";
import { loadStreetTiles, streetTilesAllowed } from "./streetTiles";

/** The names of towns and districts, which the map's colours go under. */
export const PLACE_NAMES_LAYER_ID = "places-labels";

const IS_CITY_OR_TOWN: ExpressionSpecification = [
  "match",
  ["get", "kind_detail"],
  ["city", "town"],
  true,
  false,
];

/**
 * The list of tiles takes about 100 ms on home broadband, 410 at 50 Mbit/s with
 * long delays, and 690 on slow 4G.
 */
const SLOW_LIST_MS = 500;
/** Longer than the first map's data takes on slow 4G, in milliseconds. */
const LONGEST_TILE_WAIT_MS = 10_000;

let pmtilesProtocolRegistered = false;

/**
 * Register the pmtiles:// protocol with MapLibre GL JS once per page lifecycle.
 */
export function registerPmtilesProtocol(): void {
  if (pmtilesProtocolRegistered) {
    return;
  }
  const protocol = new Protocol();
  maplibregl.addProtocol("pmtiles", async (request, controller) => {
    // The list of tiles is small and comes first, so time the connection by it.
    if (request.type === "json") {
      const list = await protocol.tile(request, controller);
      // Ask the browser, as a timer here would count time when the page is busy.
      const [download] = performance.getEntriesByName(
        request.url.replace("pmtiles://", ""),
      );
      // When it is quick or saved from last time, waiting would only put the
      // streets behind the work of colouring the areas.
      if (download && download.duration < SLOW_LIST_MS) loadStreetTiles();
      return list;
    }
    await streetTilesAllowed;
    // Skip any tile that the map moved away from in the meantime.
    controller.signal.throwIfAborted();
    return protocol.tile(request, controller);
  });
  // Show the streets even if the data stalls.
  setTimeout(loadStreetTiles, LONGEST_TILE_WAIT_MS);
  pmtilesProtocolRegistered = true;
}

/**
 * Build an editorial muted light vector style backed by a self-hosted
 * Protomaps PMTiles archive on Cloudflare R2. Target tile schema v4, which
 * stores the feature class in "kind" (v3 used a "pmap:" prefix).
 */
export function buildProtomapsStyle(pmtilesUrl: string): StyleSpecification {
  const normalizedUrl = pmtilesUrl.startsWith("pmtiles://")
    ? pmtilesUrl
    : `pmtiles://${pmtilesUrl}`;

  return {
    version: 8,
    name: "London Commute Editorial (Protomaps)",
    glyphs:
      "https://protomaps.github.io/basemaps-assets/fonts/{fontstack}/{range}.pbf",
    sources: {
      protomaps: {
        type: "vector",
        url: normalizedUrl,
        attribution:
          "Map data &copy; OpenStreetMap contributors, Protomaps",
      },
    },
    layers: [
      {
        id: "background",
        type: "background",
        paint: {
          "background-color": "#f4f2ec",
        },
      },
      {
        id: "earth",
        type: "fill",
        source: "protomaps",
        "source-layer": "earth",
        // Skip the cliff lines and island label points in this layer.
        filter: ["==", "$type", "Polygon"],
        paint: {
          "fill-color": "#f4f2ec",
        },
      },
      {
        id: "landuse-parks",
        type: "fill",
        source: "protomaps",
        "source-layer": "landuse",
        filter: [
          "in",
          "kind",
          "park",
          "wood",
          "forest",
          "grass",
          "grassland",
          "meadow",
          "nature_reserve",
        ],
        paint: {
          "fill-color": "#e5ece0",
          "fill-opacity": 0.75,
        },
      },
      {
        id: "water",
        type: "fill",
        source: "protomaps",
        "source-layer": "water",
        // Skip river and canal centre lines, which would fill as wedges.
        filter: ["==", "$type", "Polygon"],
        paint: {
          "fill-color": "#cbdce6",
        },
      },
      {
        id: "roads-minor",
        type: "line",
        source: "protomaps",
        "source-layer": "roads",
        minzoom: 11,
        filter: ["==", "kind", "minor_road"],
        paint: {
          "line-color": "#e3e0d8",
          "line-width": 0.8,
        },
      },
      {
        id: "roads-major",
        type: "line",
        source: "protomaps",
        "source-layer": "roads",
        filter: ["in", "kind", "highway", "major_road"],
        paint: {
          "line-color": "#d6d1c6",
          "line-width": [
            "interpolate",
            ["linear"],
            ["zoom"],
            8,
            0.7,
            13,
            2.2,
          ],
        },
      },
      {
        id: "railways",
        type: "line",
        source: "protomaps",
        "source-layer": "roads",
        filter: ["==", "kind", "rail"],
        paint: {
          "line-color": "#b7b2a6",
          "line-width": 1.1,
          "line-dasharray": [3, 2],
        },
      },
      {
        id: "boundaries",
        type: "line",
        source: "protomaps",
        "source-layer": "boundaries",
        paint: {
          "line-color": "#c9c4b8",
          "line-width": 0.9,
          "line-dasharray": [4, 2],
        },
      },
      {
        id: PLACE_NAMES_LAYER_ID,
        type: "symbol",
        source: "protomaps",
        "source-layer": "places",
        layout: {
          "text-field": ["get", "name"],
          "text-size": [
            "interpolate",
            ["linear"],
            ["zoom"],
            8,
            ["case", IS_CITY_OR_TOWN, 11.5, 10],
            13,
            ["case", IS_CITY_OR_TOWN, 15, 13],
          ],
          "text-font": [
            "case",
            IS_CITY_OR_TOWN,
            ["literal", ["Noto Sans Medium"]],
            ["literal", ["Noto Sans Regular"]],
          ],
          // Where names would overlap, keep the biggest place.
          "symbol-sort-key": ["-", ["coalesce", ["get", "population"], 0]],
        },
        paint: {
          "text-color": ["case", IS_CITY_OR_TOWN, "#1a222b", "#434952"],
          "text-halo-color": "rgba(248, 247, 243, 0.9)",
          "text-halo-width": 1.8,
        },
      },
    ],
  };
}

/** Use OpenStreetMap Standard for small interactive demos. */
function buildDemoStyle(): StyleSpecification {
  return {
    version: 8,
    name: "London Commute (OpenStreetMap)",
    sources: {
      "osm": {
        type: "raster",
        tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
        tileSize: 256,
        attribution:
          '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
      },
    },
    layers: [
      {
        id: "background",
        type: "background",
        paint: {
          "background-color": "#f4f2ec",
        },
      },
      {
        id: "osm-layer",
        type: "raster",
        source: "osm",
        minzoom: 0,
        maxzoom: 19,
        paint: {
          "raster-saturation": -0.78,
          "raster-contrast": -0.08,
          "raster-opacity": 0.72,
        },
      },
    ],
  };
}

/**
 * Select the Protomaps PMTiles style when VITE_PMTILES_URL is provided,
 * otherwise use the demo raster tiles.
 */
export function resolveBasemapStyle(
  pmtilesUrl?: string,
): StyleSpecification {
  const trimmed = pmtilesUrl?.trim();
  if (trimmed) {
    return buildProtomapsStyle(trimmed);
  }
  return buildDemoStyle();
}
