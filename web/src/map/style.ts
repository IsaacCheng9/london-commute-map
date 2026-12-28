import maplibregl, { type StyleSpecification } from "maplibre-gl";
import { Protocol } from "pmtiles";

let pmtilesProtocolRegistered = false;

/**
 * Register the pmtiles:// protocol with MapLibre GL JS once per page lifecycle.
 */
export function registerPmtilesProtocol(): void {
  if (pmtilesProtocolRegistered) {
    return;
  }
  const protocol = new Protocol();
  maplibregl.addProtocol("pmtiles", protocol.tile);
  pmtilesProtocolRegistered = true;
}

/**
 * Build an editorial muted light vector style backed by a self-hosted
 * Protomaps PMTiles archive on Cloudflare R2.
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
          "pmap:kind",
          "park",
          "forest",
          "grass",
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
        filter: ["==", "pmap:kind", "minor_road"],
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
        filter: [
          "in",
          "pmap:kind",
          "highway",
          "major_road",
          "medium_road",
        ],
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
        filter: ["==", "pmap:kind", "rail"],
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
        id: "places-labels",
        type: "symbol",
        source: "protomaps",
        "source-layer": "places",
        layout: {
          "text-field": ["get", "name"],
          "text-size": ["interpolate", ["linear"], ["zoom"], 8, 10, 13, 13],
          "text-font": ["Noto Sans Regular"],
        },
        paint: {
          "text-color": "#434952",
          "text-halo-color": "#f8f7f3",
          "text-halo-width": 1.2,
        },
      },
    ],
  };
}

/**
 * Build a zero-API-key Carto Positron raster fallback style so the map renders
 * crisp light editorial cartography when VITE_PMTILES_URL is unset.
 */
export function buildDefaultPositronStyle(): StyleSpecification {
  return {
    version: 8,
    name: "London Commute Editorial (Carto Positron)",
    sources: {
      "carto-positron": {
        type: "raster",
        tiles: [
          "https://a.basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png",
          "https://b.basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png",
          "https://c.basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png",
        ],
        tileSize: 256,
        attribution:
          "&copy; OpenStreetMap contributors &copy; CARTO",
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
        id: "carto-positron-layer",
        type: "raster",
        source: "carto-positron",
        minzoom: 0,
        maxzoom: 19,
        paint: {
          "raster-saturation": -0.25,
          "raster-contrast": 0.04,
          "raster-opacity": 0.92,
        },
      },
    ],
  };
}

/**
 * Select the Protomaps PMTiles style when VITE_PMTILES_URL is provided,
 * otherwise fall back to the zero-key Positron style.
 */
export function resolveBasemapStyle(
  pmtilesUrl?: string,
): StyleSpecification {
  const trimmed = pmtilesUrl?.trim();
  if (trimmed) {
    return buildProtomapsStyle(trimmed);
  }
  return buildDefaultPositronStyle();
}
