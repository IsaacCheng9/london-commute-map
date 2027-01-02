import { cellToBoundary } from "h3-js";
import maplibregl, {
  type GeoJSONSource,
  type Map as MapLibreMap,
} from "maplibre-gl";
import { HEX_COLOUR_KEYS, type HexFeatureProperties } from "./hexLayer";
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
    const before = this.shown;
    this.shown = new Map(hexes.map((hex) => [hex.h3Index, hex]));
    this.loadShapes();
    this.sendChanges(before);
    if (isOutlined || hadLine) void this.drawLine();
  }

  /**
   * Send every value again after the drawing context was lost.
   *
   * The worker keeps the shapes it had, but not any that were due meanwhile.
   */
  restore(): void {
    this.loadShapes();
    this.sendChanges(new Map());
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

  private sendChanges(before: ReadonlyMap<string, HexFeatureProperties>): void {
    for (const [h3Index, id] of this.ids) {
      const was = before.get(h3Index);
      const is = this.shown.get(h3Index);
      // Read each figure once and fill the update in place, as making an array
      // and then Object.fromEntries per area cost more than the setting did.
      let update: Record<string, unknown> | undefined;
      for (const key of HEX_COLOUR_KEYS) {
        const next = is?.[key];
        // Leave a figure that no colour reads any more, as blanking them all
        // would slow the next change. It is sent again before it is next read.
        if (was?.[key] !== next && !(is && next === undefined))
          (update ??= {})[key] = next ?? null;
      }
      if (!update) continue;
      // Blank old values instead of removing them, because MapLibre drops a
      // zero or false that is set soon after a removal.
      this.map.setFeatureState(
        { source: this.sourceId, sourceLayer: HEX_TILE_LAYER, id },
        update,
      );
    }
  }
}
