import { cellToBoundary } from "h3-js";
import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import { HEX_COLOUR_KEYS, type HexFeatureProperties } from "./hexLayer";

/**
 * Keep every hexagon's shape on the map, and send only the values that change.
 *
 * Sending shapes again freezes the page, because MapLibre copies them all to
 * its worker and cuts them into tiles. Areas without a commute stay on the map
 * without values, which the colour rules draw as clear.
 */
export class HexShapes {
  /** Number each area for good, as MapLibre needs numbers to set values. */
  private readonly ids = new Map<string, number>();
  /** Count the areas whose shapes the map has, as a load can fail. */
  private loaded = 0;
  private shown: ReadonlyMap<string, HexFeatureProperties> = new Map();

  constructor(
    private readonly map: MapLibreMap,
    private readonly sourceId: string,
  ) {}

  /** Return an area's figures, or undefined if the map does not show it. */
  get(h3Index: unknown): HexFeatureProperties | undefined {
    return this.shown.get(h3Index as string);
  }

  /** Show these areas alone, loading only the shapes not yet on the map. */
  update(hexes: readonly HexFeatureProperties[]): void {
    for (const { h3Index } of hexes) {
      if (!this.ids.has(h3Index)) this.ids.set(h3Index, this.ids.size);
    }
    const before = this.shown;
    this.shown = new Map(hexes.map((hex) => [hex.h3Index, hex]));
    this.loadShapes();
    this.sendChanges(before);
  }

  /**
   * Send every value again after the drawing context was lost.
   *
   * MapLibre keeps the shapes it had, but not any that were due meanwhile.
   */
  restore(): void {
    this.loadShapes();
    this.sendChanges(new Map());
  }

  private loadShapes(): void {
    const source = this.map.getSource<GeoJSONSource>(this.sourceId);
    if (!source || this.loaded === this.ids.size) return;
    const areas = [...this.ids];
    // Outlines overlap, so draw in the order of the map data, which is sorted.
    if (this.loaded > 0) areas.sort(([a], [b]) => (a < b ? -1 : 1));
    source.setData({
      type: "FeatureCollection",
      features: areas.map(([h3Index, id]) => ({
        type: "Feature",
        id,
        properties: { h3Index },
        geometry: {
          type: "Polygon",
          // Ask for closed [lng, lat] rings, as GeoJSON needs.
          coordinates: [cellToBoundary(h3Index, true)],
        },
      })),
    });
    this.loaded = this.ids.size;
  }

  private sendChanges(before: ReadonlyMap<string, HexFeatureProperties>): void {
    for (const [h3Index, id] of this.ids) {
      const was = before.get(h3Index);
      const is = this.shown.get(h3Index);
      // Leave a figure that no colour reads any more, as blanking them all
      // would slow the next change. It is sent again before it is next read.
      const changed = HEX_COLOUR_KEYS.filter(
        (key) =>
          was?.[key] !== is?.[key] && !(is && is[key] === undefined),
      );
      if (changed.length === 0) continue;
      // Blank old values instead of removing them, because MapLibre drops a
      // zero or false that is set soon after a removal.
      this.map.setFeatureState(
        { source: this.sourceId, id },
        Object.fromEntries(changed.map((key) => [key, is?.[key] ?? null])),
      );
    }
  }
}
