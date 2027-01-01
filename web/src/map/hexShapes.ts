import { cellToBoundary } from "h3-js";
import maplibregl, {
  type GeoJSONSource,
  type Map as MapLibreMap,
} from "maplibre-gl";
import {
  getHexColourKeys,
  type HexColourKey,
  type HexFeatureProperties,
} from "./hexLayer";
import { HEX_TILE_LAYER, HEX_TILES_PROTOCOL, RING_LENGTH } from "./hexTiles";
import type { HexTileRequest } from "./hexTileWorker";
// Build this small worker into the page's own script, to save a download that
// the first map would wait for.
import HexTileWorker from "./hexTileWorker?worker&inline";

/**
 * Keep every hexagon's shape on the map, and send only the values that change.
 *
 * A worker makes the shapes into tiles as the map asks for them, so the page
 * does not freeze. Areas without a commute stay on the map without values,
 * which the colour rules draw as clear.
 */
export class HexShapes {
  /** Number each area for good, as MapLibre needs numbers to set values. */
  private readonly ids = new Map<string, number>();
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
  private outlined: readonly number[] = [];
  private linesAsked = 0;
  private lastLine = 0;

  constructor(
    private readonly map: MapLibreMap,
    private readonly sourceId: string,
    private readonly lineSourceId: string,
  ) {
    maplibregl.addProtocol(HEX_TILES_PROTOCOL, ({ url }) => this.getTile(url));
  }

  /** Return an area's figures, or undefined if the map does not show it. */
  get(h3Index: unknown): HexFeatureProperties | undefined {
    return this.shown.get(h3Index as string);
  }

  /**
   * Show these areas alone, loading only the shapes not yet on the map. Draw a
   * line round those that fit the limits if asked to.
   */
  update(hexes: readonly HexFeatureProperties[], isOutlined = false): void {
    for (const { h3Index } of hexes) {
      if (!this.ids.has(h3Index)) this.ids.set(h3Index, this.ids.size);
    }
    const hadLine = this.outlined.length > 0;
    this.outlined = isOutlined
      ? hexes.flatMap(({ h3Index, fits }) =>
          fits ? this.ids.get(h3Index)! : [],
        )
      : [];
    this.shown = new Map(hexes.map((hex) => [hex.h3Index, hex]));
    this.loadShapes();
    this.sendChanges();
    if (isOutlined || hadLine) void this.drawLine();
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
    void this.drawLine();
  }

  private loadShapes(): void {
    if (!this.map.getSource(this.sourceId)) return;
    if (this.loaded === this.ids.size) return;
    // A tile still on its way would keep its old shapes for good, so wait.
    if (!this.map.isSourceLoaded(this.sourceId)) {
      this.map.once("render", () => {
        this.loadShapes();
        void this.drawLine();
      });
      return;
    }
    const h3Indexes = [...this.ids.keys()].slice(this.loaded);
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

  /** Have the worker find the line, as doing it here would slow each step. */
  private async drawLine(): Promise<void> {
    // Wait for every shape to load, which draws the line again.
    if (this.loaded < this.ids.size) return;
    const turn = ++this.linesAsked;
    const coordinates = await this.fetch<number[][][]>({
      outlined: this.outlined,
    });
    // Never go back to an older line, if the answers come out of order.
    if (turn < this.lastLine) return;
    this.lastLine = turn;
    this.map
      .getSource<GeoJSONSource>(this.lineSourceId)
      ?.setData({ type: "MultiLineString", coordinates });
  }

  private async getTile(url: string): Promise<{ data: Uint8Array }> {
    const [z, x, y] = url.split("/").slice(-3).map(Number);
    return { data: await this.fetch({ z: z!, x: x!, y: y! }) };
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
      // Leave a figure that no colour reads any more, as blanking them all
      // would slow the next change. It is sent again before it is next read.
      const changed = this.colourKeys.filter(
        (key) =>
          (was?.[key] ?? null) !== (is?.[key] ?? null) &&
          !(is && is[key] === undefined),
      );
      if (changed.length === 0) continue;
      const last = was ?? {};
      for (const key of changed) last[key] = is?.[key] ?? null;
      this.sent.set(h3Index, last);
      // Blank old values instead of removing them, because MapLibre drops a
      // zero or false that is set soon after a removal.
      this.map.setFeatureState(
        { source: this.sourceId, sourceLayer: HEX_TILE_LAYER, id },
        Object.fromEntries(changed.map((key) => [key, is?.[key] ?? null])),
      );
    }
  }
}
