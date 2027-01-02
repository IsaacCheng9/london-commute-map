import { cellToBoundary } from "h3-js";
import maplibregl, { type Map as MapLibreMap } from "maplibre-gl";
import {
  DEFAULT_RENT_BEDROOM_BAND,
  getModeMinutes,
  getRentForBand,
  type HexCommuteCell,
  type ReliabilityMode,
  type RentBedroomBand,
} from "../worker/types";
import {
  buildHexProperty,
  getHexColourKeys,
  getHexPropertiesSource,
  MAX_RENT_UNCAPPED_GBP,
  type HexColourKey,
  type HexFeatureProperties,
  type HexPropertiesSource,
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

function sameIdsPrefix(
  a: Uint32Array,
  b: Uint32Array,
  bLength: number,
): boolean {
  if (a.length !== bLength) return false;
  for (let i = 0; i < bLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function growFloat64(prev: Float64Array, nextCap: number) {
  const next = new Float64Array(nextCap);
  next.set(prev);
  next.fill(Number.NaN, prev.length);
  return next;
}

function growInt8(prev: Int8Array, nextCap: number) {
  const next = new Int8Array(nextCap);
  next.set(prev);
  return next;
}

function growUint32(prev: Uint32Array, nextCap: number) {
  const next = new Uint32Array(nextCap);
  next.set(prev);
  return next;
}

function growInt32(prev: Int32Array, nextCap: number) {
  const next = new Int32Array(nextCap);
  next.set(prev);
  return next;
}

function computeCellFits(
  cell: HexCommuteCell,
  active: number | null,
  maxCutoffMins: number,
  maxRentGbp: number,
  rentBedrooms: RentBedroomBand,
  uncappedRent: boolean,
  maxCrime: number | null,
  allowedAreas: ReadonlySet<string> | null,
): boolean {
  if (active === null || active > maxCutoffMins) return false;
  if (!uncappedRent) {
    const rent = getRentForBand(cell, rentBedrooms);
    if (rent <= 0 || rent > maxRentGbp) return false;
  }
  if (maxCrime !== null) {
    const rate = cell.crimeRatePer1k ?? 0;
    if (!Number.isFinite(rate) || rate <= 0 || rate > maxCrime) return false;
  }
  return allowedAreas === null || allowedAreas.has(cell.h3Index);
}

function resolveFitParams(source: HexPropertiesSource) {
  const { options } = source;
  const maxCrime =
    (options.hasCrime ?? true) &&
    options.maxCrimePer1k !== null &&
    options.maxCrimePer1k !== undefined
      ? options.maxCrimePer1k
      : null;
  return {
    mode: options.mode,
    maxCutoffMins: options.maxCutoffMins,
    maxRentGbp: options.maxRentGbp,
    rentBedrooms: options.rentBedrooms ?? DEFAULT_RENT_BEDROOM_BAND,
    uncappedRent: options.maxRentGbp >= MAX_RENT_UNCAPPED_GBP,
    maxCrime,
    allowedAreas: options.allowedAreas ?? null,
  };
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
  /** Latest lazy cell source, or null when update received plain hexes. */
  private currentSource: HexPropertiesSource | null = null;
  /** Latest plain hex list, or null when update received a lazy cell source. */
  private currentHexes: readonly HexFeatureProperties[] | null = null;
  /** Previous cells array reference, reused to skip ID lookup on slider ticks. */
  private lastCells: readonly HexCommuteCell[] | null = null;
  /** Monotonic generation marking which feature IDs are currently shown. */
  private shownGeneration = 0;
  private shownGenById = new Uint32Array(0);
  private shownPosById = new Int32Array(0);
  /** Feature ID for each index in the current cells/hexes list. */
  private activeIds = new Uint32Array(0);
  /** Reusable scratch buffers for fit-line IDs and per-cell fits flags. */
  private outlineScratch = new Uint32Array(0);
  private fitsScratch = new Uint8Array(0);
  /**
   * Last feature-state values sent to MapLibre, stored in flat typed arrays
   * indexed by integer feature ID. NaN encodes null for numbers; sentFits
   * encodes 0 = null, 1 = false, 2 = true.
   */
  private sentActiveMins = new Float64Array(0);
  private sentFits = new Int8Array(0);
  private sentFragilityMins = new Float64Array(0);
  private sentMedianRentGbp = new Float64Array(0);
  private sentTotalGbp = new Float64Array(0);
  private sentCrimeRatePer1k = new Float64Array(0);
  private sentAspect = new Float64Array(0);
  /** The figures that the colours on the map read. */
  private colourKeys: readonly HexColourKey[] = getHexColourKeys("commute");
  private isDefaultCommuteKeys = true;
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
    if (typeof h3Index !== "string") return undefined;
    const id = this.ids.get(h3Index);
    return id === undefined ? undefined : this.getById(id);
  }

  /** Return an area's figures by its numeric vector tile feature ID. */
  getById(id: number): HexFeatureProperties | undefined {
    if (
      id < 0 ||
      id >= this.h3ById.length ||
      this.shownGenById[id] !== this.shownGeneration
    ) {
      return undefined;
    }
    const pos = this.shownPosById[id]!;
    if (this.currentSource) {
      return buildHexProperty(
        this.currentSource.cells[pos]!,
        this.currentSource.options,
      );
    }
    return this.currentHexes?.[pos];
  }

  /** Return the closed [lng, lat] boundary ring for a shown area, if any. */
  getBoundary(h3Index: unknown): [number, number][] | undefined {
    if (typeof h3Index !== "string") return undefined;
    const id = this.ids.get(h3Index);
    if (id === undefined || this.shownGenById[id] !== this.shownGeneration) {
      return undefined;
    }
    return cellToBoundary(h3Index, true) as [number, number][];
  }

  /**
   * Show these areas alone, loading only the shapes not yet on the map. Draw a
   * line round those that fit the limits if asked to.
   */
  update(hexes: readonly HexFeatureProperties[], isOutlined = false): void {
    const source = getHexPropertiesSource(hexes);
    this.currentSource = source ?? null;
    this.currentHexes = source ? null : hexes;

    const length = source ? source.cells.length : hexes.length;
    const reuseCellIds = source !== undefined && source.cells === this.lastCells;

    if (!reuseCellIds) {
      this.lastCells = source ? source.cells : null;
      this.shownGeneration = (this.shownGeneration + 1) >>> 0;
      if (this.shownGeneration === 0) {
        this.shownGenById.fill(0);
        this.shownGeneration = 1;
      }
      this.ensureActiveCapacity(length);
      const gen = this.shownGeneration;
      const items: readonly { readonly h3Index: string }[] = source
        ? source.cells
        : hexes;
      const { h3ById, activeIds } = this;
      for (let i = 0; i < length; i++) {
        const h3Index = items[i]!.h3Index;
        // Reuse the feature ID from the same slot of the previous snapshot so
        // workplace and day switches avoid 32k Map lookups even after bus hexes
        // were appended to h3ById out of sorted H3 order.
        const prevId = activeIds[i]!;
        const id =
          prevId < h3ById.length && h3ById[prevId] === h3Index
            ? prevId
            : this.assignId(h3Index);
        activeIds[i] = id;
        this.shownGenById[id] = gen;
        this.shownPosById[id] = i;
      }
    }

    let useFitsScratch = false;
    let fitCount = 0;
    if (isOutlined && length > 0) {
      if (source) {
        fitCount = this.fillSourceOutline(source);
        useFitsScratch = true;
      } else {
        for (let i = 0; i < length; i++) {
          if (hexes[i]!.fits) {
            this.outlineScratch[fitCount++] = this.activeIds[i]!;
          }
        }
      }
    }
    if (!sameIdsPrefix(this.outlined, this.outlineScratch, fitCount)) {
      this.outlined =
        fitCount === 0
          ? new Uint32Array(0)
          : this.outlineScratch.slice(0, fitCount);
      this.lineDirty = true;
    }

    this.loadShapes();
    this.sendChanges(useFitsScratch);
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
    this.isDefaultCommuteKeys =
      keys.length === 2 && keys[0] === "activeMins" && keys[1] === "fits";
    // The map takes no values before it has the source, which is fine: the
    // next update sends everything it has taken since.
    if (this.map.getSource(this.sourceId)) this.sendChanges(false);
  }

  /**
   * Send every value again after the drawing context was lost.
   *
   * The worker keeps the shapes it had, but not any that were due meanwhile.
   */
  restore(): void {
    this.loadShapes();
    this.clearSent();
    this.sendChanges(false);
    if (this.outlined.length > 0 || this.lineDirty) {
      this.lineDirty = true;
      this.syncOutline();
    }
  }

  private ensureIdCapacity(minCap: number): void {
    if (minCap <= this.shownGenById.length) return;
    let nextCap = Math.max(64, this.shownGenById.length);
    while (nextCap < minCap) nextCap *= 2;
    this.shownGenById = growUint32(this.shownGenById, nextCap);
    this.shownPosById = growInt32(this.shownPosById, nextCap);
    this.sentActiveMins = growFloat64(this.sentActiveMins, nextCap);
    this.sentFits = growInt8(this.sentFits, nextCap);
    this.sentFragilityMins = growFloat64(this.sentFragilityMins, nextCap);
    this.sentMedianRentGbp = growFloat64(this.sentMedianRentGbp, nextCap);
    this.sentTotalGbp = growFloat64(this.sentTotalGbp, nextCap);
    this.sentCrimeRatePer1k = growFloat64(this.sentCrimeRatePer1k, nextCap);
    this.sentAspect = growFloat64(this.sentAspect, nextCap);
  }

  private ensureActiveCapacity(minCap: number): void {
    if (minCap <= this.activeIds.length) return;
    let nextCap = Math.max(64, this.activeIds.length);
    while (nextCap < minCap) nextCap *= 2;
    this.activeIds = growUint32(this.activeIds, nextCap);
    this.outlineScratch = new Uint32Array(nextCap);
    this.fitsScratch = new Uint8Array(nextCap);
  }

  private assignId(h3Index: string): number {
    let id = this.ids.get(h3Index);
    if (id === undefined) {
      id = this.h3ById.length;
      this.ids.set(h3Index, id);
      this.h3ById.push(h3Index);
      this.ensureIdCapacity(id + 1);
    }
    return id;
  }

  private clearSent(): void {
    const count = this.h3ById.length;
    this.sentActiveMins.fill(Number.NaN, 0, count);
    this.sentFits.fill(0, 0, count);
    this.sentFragilityMins.fill(Number.NaN, 0, count);
    this.sentMedianRentGbp.fill(Number.NaN, 0, count);
    this.sentTotalGbp.fill(Number.NaN, 0, count);
    this.sentCrimeRatePer1k.fill(Number.NaN, 0, count);
    this.sentAspect.fill(Number.NaN, 0, count);
  }

  /**
   * Compute fits for every cell in a lazy source once, populating both the
   * outline scratch buffer and fitsScratch for sendChanges to reuse.
   */
  private fillSourceOutline(source: HexPropertiesSource): number {
    const { cells } = source;
    const {
      mode,
      maxCutoffMins,
      maxRentGbp,
      rentBedrooms,
      uncappedRent,
      maxCrime,
      allowedAreas,
    } = resolveFitParams(source);
    let fitCount = 0;

    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i]!;
      const active = getModeMinutes(cell, mode);
      const fits = computeCellFits(
        cell,
        active,
        maxCutoffMins,
        maxRentGbp,
        rentBedrooms,
        uncappedRent,
        maxCrime,
        allowedAreas,
      );
      this.fitsScratch[i] = fits ? 1 : 0;
      if (fits) {
        this.outlineScratch[fitCount++] = this.activeIds[i]!;
      }
    }
    return fitCount;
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
  private sendChanges(useFitsScratch: boolean): void {
    if (this.h3ById.length === 0) return;
    if (this.currentSource && this.isDefaultCommuteKeys) {
      this.sendCommuteSourceChanges(this.currentSource, useFitsScratch);
      return;
    }
    if (this.currentSource) {
      this.sendGeneralSourceChanges(this.currentSource, useFitsScratch);
      return;
    }
    this.sendPlainHexChanges();
  }

  /**
   * Fast path for the default commute overlay on lazy cells: reads only
   * activeMins and fits against flat typed arrays with zero allocations for
   * unchanged cells.
   */
  private sendCommuteSourceChanges(
    source: HexPropertiesSource,
    useFitsScratch: boolean,
  ): void {
    const { cells } = source;
    const {
      mode,
      maxCutoffMins,
      maxRentGbp,
      rentBedrooms,
      uncappedRent,
      maxCrime,
      allowedAreas,
    } = resolveFitParams(source);
    const totalIds = this.h3ById.length;
    const gen = this.shownGeneration;
    const {
      shownGenById,
      shownPosById,
      sentActiveMins,
      sentFits,
      fitsScratch,
      sourceId,
      map,
    } = this;

    for (let id = 0; id < totalIds; id++) {
      if (shownGenById[id] !== gen) {
        const activeChanged = !Number.isNaN(sentActiveMins[id]!);
        const fitsChanged = sentFits[id] !== 0;
        if (!activeChanged && !fitsChanged) continue;
        const update: Partial<Record<HexColourKey, unknown>> = {};
        if (activeChanged) {
          sentActiveMins[id] = Number.NaN;
          update.activeMins = null;
        }
        if (fitsChanged) {
          sentFits[id] = 0;
          update.fits = null;
        }
        map.setFeatureState(
          { source: sourceId, sourceLayer: HEX_TILE_LAYER, id },
          update,
        );
        continue;
      }

      const pos = shownPosById[id]!;
      const cell = cells[pos]!;
      const active = getModeMinutes(cell, mode);
      const nextActive = active ?? -1;
      const nextFits = useFitsScratch
        ? fitsScratch[pos] === 1
        : computeCellFits(
            cell,
            active,
            maxCutoffMins,
            maxRentGbp,
            rentBedrooms,
            uncappedRent,
            maxCrime,
            allowedAreas,
          );
      const nextFitsCode = nextFits ? 2 : 1;
      const activeChanged = sentActiveMins[id] !== nextActive;
      const fitsChanged = sentFits[id] !== nextFitsCode;
      if (!activeChanged && !fitsChanged) continue;

      const update: Partial<Record<HexColourKey, unknown>> = {};
      if (activeChanged) {
        sentActiveMins[id] = nextActive;
        update.activeMins = nextActive;
      }
      if (fitsChanged) {
        sentFits[id] = nextFitsCode;
        update.fits = nextFits;
      }
      map.setFeatureState(
        { source: sourceId, sourceLayer: HEX_TILE_LAYER, id },
        update,
      );
    }
  }

  /** Diff arbitrary colour keys directly from a lazy cell source. */
  private sendGeneralSourceChanges(
    source: HexPropertiesSource,
    useFitsScratch: boolean,
  ): void {
    const { cells, options } = source;
    const { areaTotals, readAspect } = options;
    const {
      mode,
      maxCutoffMins,
      maxRentGbp,
      rentBedrooms,
      uncappedRent,
      maxCrime,
      allowedAreas,
    } = resolveFitParams(source);
    const totalIds = this.h3ById.length;
    const gen = this.shownGeneration;
    const keys = this.colourKeys;

    for (let id = 0; id < totalIds; id++) {
      const shown = this.shownGenById[id] === gen;
      const pos = shown ? this.shownPosById[id]! : -1;
      const cell = shown ? cells[pos]! : undefined;
      let update: Partial<Record<HexColourKey, unknown>> | undefined;

      for (let k = 0; k < keys.length; k++) {
        const key = keys[k]!;
        if (key === "fits") {
          const next = cell
            ? useFitsScratch
              ? this.fitsScratch[pos] === 1
              : computeCellFits(
                  cell,
                  getModeMinutes(cell, mode),
                  maxCutoffMins,
                  maxRentGbp,
                  rentBedrooms,
                  uncappedRent,
                  maxCrime,
                  allowedAreas,
                )
            : null;
          const code = next === null ? 0 : next ? 2 : 1;
          if (this.sentFits[id] !== code) {
            this.sentFits[id] = code;
            (update ??= {}).fits = next;
          }
          continue;
        }
        const next = cell
          ? readSourceNumericKey(
              cell,
              key,
              mode,
              rentBedrooms,
              areaTotals,
              readAspect,
            )
          : null;
        // Keep a missing figure until the overlay supplies it again.
        if (cell && next === undefined) continue;
        update = this.diffNumeric(id, key, next ?? null, update);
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

  /** Diff colour keys when update received plain HexFeatureProperties objects. */
  private sendPlainHexChanges(): void {
    const hexes = this.currentHexes;
    const totalIds = this.h3ById.length;
    const gen = this.shownGeneration;
    const keys = this.colourKeys;

    for (let id = 0; id < totalIds; id++) {
      const is =
        hexes && this.shownGenById[id] === gen
          ? hexes[this.shownPosById[id]!]
          : undefined;
      let update: Partial<Record<HexColourKey, unknown>> | undefined;

      for (let k = 0; k < keys.length; k++) {
        const key = keys[k]!;
        const next = is?.[key];
        // Keep a missing figure until the overlay supplies it again.
        if (is && next === undefined) continue;
        if (key === "fits") {
          const val = (next ?? null) as boolean | null;
          const code = val === null ? 0 : val ? 2 : 1;
          if (this.sentFits[id] !== code) {
            this.sentFits[id] = code;
            (update ??= {}).fits = val;
          }
          continue;
        }
        update = this.diffNumeric(
          id,
          key,
          (next ?? null) as number | null,
          update,
        );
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

  private diffNumeric(
    id: number,
    key: Exclude<HexColourKey, "fits">,
    val: number | null,
    update: Partial<Record<HexColourKey, unknown>> | undefined,
  ): Partial<Record<HexColourKey, unknown>> | undefined {
    const sent = this.getNumericSent(key);
    const was = sent[id]!;
    if (val === null) {
      if (!Number.isNaN(was)) {
        sent[id] = Number.NaN;
        (update ??= {})[key] = null;
      }
    } else if (was !== val) {
      sent[id] = val;
      (update ??= {})[key] = val;
    }
    return update;
  }

  private getNumericSent(key: Exclude<HexColourKey, "fits">): Float64Array {
    switch (key) {
      case "activeMins":
        return this.sentActiveMins;
      case "fragilityMins":
        return this.sentFragilityMins;
      case "medianRentGbp":
        return this.sentMedianRentGbp;
      case "totalGbp":
        return this.sentTotalGbp;
      case "crimeRatePer1k":
        return this.sentCrimeRatePer1k;
      case "aspect":
        return this.sentAspect;
    }
  }
}

function readSourceNumericKey(
  cell: HexCommuteCell,
  key: Exclude<HexColourKey, "fits">,
  mode: ReliabilityMode,
  rentBedrooms: RentBedroomBand,
  areaTotals: ReadonlyMap<string, number> | null | undefined,
  readAspect: ((h3Index: string) => number) | undefined,
): number | undefined {
  switch (key) {
    case "activeMins":
      return getModeMinutes(cell, mode) ?? -1;
    case "medianRentGbp":
      return getRentForBand(cell, rentBedrooms);
    case "totalGbp":
      return areaTotals ? (areaTotals.get(cell.h3Index) ?? 0) : -1;
    case "crimeRatePer1k":
      return cell.crimeRatePer1k ?? 0;
    case "fragilityMins":
      return cell.scheduledMins !== null && cell.p90Mins !== null
        ? Math.max(0, cell.p90Mins - cell.scheduledMins)
        : -1;
    case "aspect":
      return readAspect?.(cell.h3Index);
  }
}
