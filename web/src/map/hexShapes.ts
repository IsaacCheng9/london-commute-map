import { cellToBoundary } from "h3-js";
import maplibregl, { type Map as MapLibreMap } from "maplibre-gl";
import {
  getHexColourKeys,
  type HexColourKey,
  type HexFeatureProperties,
} from "./hexLayer";
import {
  FIT_LINE_PROTOCOL,
  HEX_TILE_LAYER,
  HEX_TILES_PROTOCOL,
  RING_LENGTH,
} from "./hexTiles";
import type { HexTileRequest } from "./hexTileWorker";
// Build this small worker into the page's own script, to save a download that
// the first map would wait for.
import HexTileWorker from "./hexTileWorker?worker&inline";

function sameIds(a: Uint32Array, b: Uint32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Keep every hexagon's shape on the map, and send only the values that change.
 *
 * A worker makes both the hex shapes and the fit-line boundary into vector
 * tiles as the map asks for them, so the page does not freeze and MapLibre
 * avoids indexing thousands of GeoJSON line segments. Areas without a commute
 * stay on the map without values, which the colour rules draw as clear.
 */
export class HexShapes {
  /** Number each area for good, as MapLibre needs numbers to set values. */
  private readonly ids = new Map<string, number>();
  /** Map integer tile feature IDs back to H3 indexes in O(1). */
  private readonly h3ById: string[] = [];
  /** Count the areas whose shapes the map has, as a load can fail. */
  private loaded = 0;
  private shown: ReadonlyMap<string, HexFeatureProperties> = new Map();
  /**
   * What the map last received for each area, of the figures its colours
   * read. The figures no colour reads are left out, which is what 'unchanged'
   * means below: unchanged among the ones the colours look at.
   */
  private sent = new Map<string, Partial<Record<HexColourKey, unknown>>>();
  /** The figures that the colours on the map read. */
  private colourKeys: readonly HexColourKey[] = getHexColourKeys("commute");
  private readonly worker = new HexTileWorker();
  /** The numbers of the areas to draw a line round. */
  private outlined = new Uint32Array(0);
  /** The outline IDs last sent to the tile worker. */
  private sentOutline = new Uint32Array(0);
  private lineDirty = false;
  private lineWaitScheduled = false;
  private lineRefreshScheduled = false;

  constructor(
    private readonly map: MapLibreMap,
    private readonly sourceId: string,
    private readonly lineSourceId: string,
  ) {
    maplibregl.addProtocol(HEX_TILES_PROTOCOL, ({ url }) =>
      this.getTile(url, false),
    );
    maplibregl.addProtocol(FIT_LINE_PROTOCOL, ({ url }) =>
      this.getTile(url, true),
    );
  }

  /** Return an area's figures, or undefined if the map does not show it. */
  get(h3Index: unknown): HexFeatureProperties | undefined {
    return this.shown.get(h3Index as string);
  }

  /** Return an area's figures by its numeric vector tile feature ID. */
  getById(id: number): HexFeatureProperties | undefined {
    const h3Index = this.h3ById[id];
    return h3Index === undefined ? undefined : this.shown.get(h3Index);
  }

  /** Return the closed [lng, lat] boundary ring for a shown area, if any. */
  getBoundary(h3Index: unknown): [number, number][] | undefined {
    if (typeof h3Index !== "string" || !this.shown.has(h3Index)) {
      return undefined;
    }
    return cellToBoundary(h3Index, true) as [number, number][];
  }

  /**
   * Show these areas alone, loading only the shapes not yet on the map. Draw a
   * line round those that fit the limits if asked to.
   */
  update(hexes: readonly HexFeatureProperties[], isOutlined = false): void {
    for (const { h3Index } of hexes) {
      if (!this.ids.has(h3Index)) {
        this.ids.set(h3Index, this.h3ById.length);
        this.h3ById.push(h3Index);
      }
    }
    let nextOutlined: Uint32Array<ArrayBuffer>;
    if (isOutlined) {
      let fitCount = 0;
      for (let i = 0; i < hexes.length; i++) {
        if (hexes[i]!.fits) fitCount++;
      }
      nextOutlined = new Uint32Array(fitCount);
      let k = 0;
      for (let i = 0; i < hexes.length; i++) {
        const hex = hexes[i]!;
        if (hex.fits) nextOutlined[k++] = this.ids.get(hex.h3Index)!;
      }
    } else {
      nextOutlined = new Uint32Array(0);
    }
    if (!sameIds(this.outlined, nextOutlined)) {
      this.outlined = nextOutlined;
      this.lineDirty = true;
    }
    this.shown = new Map(hexes.map((hex) => [hex.h3Index, hex]));
    this.loadShapes();
    this.sendChanges();
    if (this.lineDirty) this.syncOutline();
  }

  /**
   * Say which figures the colours on the map now read. The others are left
   * out of what is sent, until a colour starts reading one, which sends it
   * then if the map does not already have the value it should show.
   */
  setColourKeys(keys: readonly HexColourKey[]): void {
    if (
      keys.length === this.colourKeys.length &&
      keys.every((key, i) => key === this.colourKeys[i])
    ) {
      return;
    }
    this.colourKeys = keys;
    // The map takes no values before it has the source, which is fine: the
    // next update sends everything it has taken since.
    if (this.map.getSource(this.sourceId)) this.sendChanges();
  }

  /**
   * Send every value again after the drawing context was lost.
   *
   * The worker keeps the shapes it had, but not any that were due meanwhile.
   */
  restore(): void {
    this.loadShapes();
    this.sent = new Map();
    this.sendChanges();
    if (this.outlined.length > 0 || this.lineDirty) {
      this.lineDirty = true;
      this.syncOutline();
    }
  }

  private loadShapes(): void {
    if (!this.map.getSource(this.sourceId)) return;
    if (this.loaded === this.ids.size) return;
    // A tile still on its way would keep its old shapes for good, so wait.
    if (!this.map.isSourceLoaded(this.sourceId)) {
      this.map.once("render", () => {
        this.loadShapes();
        if (this.lineDirty) this.syncOutline();
      });
      return;
    }
    const h3Indexes = this.h3ById.slice(this.loaded);
    const corners = new Float64Array(h3Indexes.length * RING_LENGTH);
    h3Indexes.forEach((h3Index, i) =>
      // Ask for closed [lng, lat] rings, as tiles need.
      corners.set(cellToBoundary(h3Index, true).flat(), i * RING_LENGTH),
    );
    this.ask({ h3Indexes, corners }, [corners.buffer]);
    this.loaded = this.ids.size;
    // Ask for the tiles again just after a frame is drawn. Choosing an area
    // pauses them until then, and MapLibre would read the old ones again.
    this.map.once("render", () => this.map.refreshTiles(this.sourceId));
    this.map.triggerRepaint();
  }

  /** Send the latest outlined IDs to the worker and refresh fit-line tiles. */
  private syncOutline(): void {
    if (!this.lineDirty) return;
    if (!this.map.getSource(this.lineSourceId)) return;
    // Wait for every shape to load in the worker before computing the outline.
    if (this.loaded < this.ids.size) return;
    // A fit-line tile still in flight would ignore refreshTiles, so wait.
    if (!this.map.isSourceLoaded(this.lineSourceId)) {
      if (!this.lineWaitScheduled) {
        this.lineWaitScheduled = true;
        this.map.once("render", () => {
          this.lineWaitScheduled = false;
          this.syncOutline();
        });
      }
      return;
    }
    if (!sameIds(this.sentOutline, this.outlined)) {
      const payload = this.outlined.slice();
      this.ask({ outlined: payload }, [payload.buffer]);
      this.sentOutline = this.outlined;
    }
    this.lineDirty = false;
    if (!this.lineRefreshScheduled) {
      this.lineRefreshScheduled = true;
      this.map.once("render", () => {
        this.lineRefreshScheduled = false;
        this.map.refreshTiles(this.lineSourceId);
      });
      this.map.triggerRepaint();
    }
  }

  private async getTile(
    url: string,
    fitLine: boolean,
  ): Promise<{ data: Uint8Array }> {
    const [z, x, y] = url.split("/").slice(-3).map(Number);
    return {
      data: await this.fetch(
        fitLine
          ? { z: z!, x: x!, y: y!, fitLine: true }
          : { z: z!, x: x!, y: y! },
      ),
    };
  }

  /** Ask the worker for something, and wait for the answer. */
  private fetch<T>(request: HexTileRequest): Promise<T> {
    const { port1, port2 } = new MessageChannel();
    this.ask(request, [port2]);
    return new Promise((resolve) => {
      port1.onmessage = ({ data }: MessageEvent<T>) => {
        port1.close();
        resolve(data);
      };
    });
  }

  private ask(request: HexTileRequest, transfer: Transferable[]): void {
    this.worker.postMessage(request, transfer);
  }

  /** Send the figures the colours read, where the map has not got them yet. */
  private sendChanges(): void {
    for (const [h3Index, id] of this.ids) {
      const is = this.shown.get(h3Index);
      const was = this.sent.get(h3Index);
      let update: Partial<Record<HexColourKey, unknown>> | undefined;
      for (const key of this.colourKeys) {
        const next = is?.[key];
        // Keep a missing figure until the overlay supplies it again.
        if (is && next === undefined) continue;
        if ((was?.[key] ?? null) !== (next ?? null))
          (update ??= {})[key] = next ?? null;
      }
      if (!update) continue;
      // Retain inactive keys without mutating earlier MapLibre updates.
      this.sent.set(h3Index, Object.assign(was ?? {}, update));
      // Blank old values instead of removing them, because MapLibre drops a
      // zero or false that is set soon after a removal.
      this.map.setFeatureState(
        { source: this.sourceId, sourceLayer: HEX_TILE_LAYER, id },
        update,
      );
    }
  }
}
