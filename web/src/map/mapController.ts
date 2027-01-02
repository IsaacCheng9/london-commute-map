import maplibregl, {
  type AddLayerObject,
  type ExpressionSpecification,
  type GeoJSONSource,
  type MapLayerMouseEvent,
} from "maplibre-gl";
import { getHexCenter } from "../shared/h3";
import { isBusStop, namePlace, nameStop } from "../ui/areaName";
import { formatHousing } from "../ui/housing";
import { MADE_BY_HTML } from "../ui/madeBy";
import { matchLineLiveStatus, type LineLiveStatus } from "../ui/tflStatus";
import {
  EMPTY_TRANSIT_NETWORK,
  type TransitLineFeatureCollection,
  type TransitNetworkMode,
  type TransitNetworkOverlay,
} from "../worker/transitNetwork";
import {
  DEFAULT_SCHOOL_KEY,
  formatCommuteMins,
  formatRentBedroomShortLabel,
  type HexExplanation,
  type PinInput,
  type RouteLeg,
  type TransitMode,
} from "../worker/types";
import { isAspect } from "./areaAspects";
import { ASPECT_SCALES } from "./aspectScales";
import {
  FIT_LINE_COLOUR,
  getHexColourKeys,
  getHexFillColorExpression,
  getHexFillOpacityExpression,
  getHexOutlineColorExpression,
  type HexFeatureProperties,
  type MapOverlayMode,
} from "./hexLayer";
import { HexShapes } from "./hexShapes";
import {
  FIT_LINE_TILE_LAYER,
  FIT_LINE_TILES_URL,
  HEX_TILE_LAYER,
  HEX_TILES_URL,
} from "./hexTiles";
import {
  PLACE_NAMES_LAYER_ID,
  registerPmtilesProtocol,
  resolveBasemapStyle,
} from "./style";

export type MapInteractionMode = "inspect" | "drop_a" | "drop_b";

export interface MapControllerCallbacks {
  readonly onHexClick: (h3Index: string) => void;
  readonly onResize?: () => void;
  /** Called when a finger, mouse, key or zoom button moves the map. */
  readonly onUserMove?: () => void;
  readonly onPinDropped: (slot: "A" | "B", lng: number, lat: number) => void;
}

export interface MapViewpoint {
  readonly center: [lng: number, lat: number];
  readonly zoom: number;
}

/** The part of a phone's map in view, in pixels from the top of the map. */
export interface MapStrip {
  readonly top: number;
  readonly bottom: number;
}

const HEX_SOURCE_ID = "commute-hexes";
const HEX_FILL_LAYER_ID = "commute-hexes-fill";
/** The line round the areas that fit, as both its source and its layer. */
const FIT_LINE_ID = "fit-line";
const TRANSIT_NETWORK_LINES_SOURCE_ID = "transit-network-lines";
const TRANSIT_NETWORK_STATIONS_SOURCE_ID = "transit-network-stations";
const TRANSIT_NETWORK_CASING_LAYER_ID = "transit-network-lines-casing";
const TRANSIT_NETWORK_LINES_LAYER_ID = "transit-network-lines";
const TRANSIT_NETWORK_STATIONS_LAYER_ID = "transit-network-stations";
const IS_NATIONAL_RAIL: ExpressionSpecification = [
  "==",
  ["get", "mode"],
  "national_rail",
];
const HEX_SELECTED_SOURCE_ID = "commute-hexes-selected";
const HEX_SELECTED_LAYER_ID = "commute-hexes-selected";
const ROUTE_LINES_SOURCE_ID = "route-overlay-lines";
const ROUTE_STOPS_SOURCE_ID = "route-overlay-stops";
const ROUTE_WALKS_CASING_LAYER_ID = "route-overlay-walks-casing";
const ROUTE_WALKS_LAYER_ID = "route-overlay-walks";
const ROUTE_LINES_CASING_LAYER_ID = "route-overlay-lines-casing";
const ROUTE_LINES_LAYER_ID = "route-overlay-lines";
const ROUTE_LINES_PIN_B_LAYER_ID = "route-overlay-lines-pin-b";
const ROUTE_STOPS_LAYER_ID = "route-overlay-stops";

const LONDON_CENTER: [number, number] = [-0.118, 51.515];
const LONDON_ZOOM = 10.1;
/** Areas are about 25px wide here, which a finger can hit. */
const TAP_ZOOM = 11.75;
const PHONE_MOVE_MS = 300;
const COMPACT_CONTROLS_MEDIA_QUERY =
  "(max-width: 768px), (hover: none) and (pointer: coarse)";

export type RoutePinSlot = "A" | "B";
export type RouteLineKind = "transit" | "walk" | "transfer";
export type RouteStopRole = "terminal" | "interchange";

export interface RouteLineFeatureProperties {
  readonly kind: RouteLineKind;
  readonly mode: TransitMode | "walk" | "transfer";
  readonly pin: RoutePinSlot;
  readonly routeName: string;
}

export interface RouteLineFeature {
  readonly type: "Feature";
  readonly properties: RouteLineFeatureProperties;
  readonly geometry: {
    readonly type: "LineString";
    readonly coordinates: readonly [
      readonly [number, number],
      readonly [number, number],
    ];
  };
}

export interface RouteLineFeatureCollection {
  readonly type: "FeatureCollection";
  readonly features: readonly RouteLineFeature[];
}

export interface RouteStopFeatureProperties {
  readonly name: string;
  readonly pin: RoutePinSlot;
  readonly role: RouteStopRole;
}

export interface RouteStopFeature {
  readonly type: "Feature";
  readonly properties: RouteStopFeatureProperties;
  readonly geometry: {
    readonly type: "Point";
    readonly coordinates: readonly [number, number];
  };
}

export interface RouteStopFeatureCollection {
  readonly type: "FeatureCollection";
  readonly features: readonly RouteStopFeature[];
}

export interface RouteOverlayGeoJson {
  readonly lines: RouteLineFeatureCollection;
  readonly stops: RouteStopFeatureCollection;
}

const TRANSIT_MODE_COLOR_EXPRESSION: ExpressionSpecification = [
  "match",
  ["get", "mode"],
  "tube",
  "#113880",
  "national_rail",
  "#b91c1c",
  "elizabeth",
  "#6950a1",
  "overground",
  "#d97706",
  "dlr",
  "#008a8e",
  "bus",
  "#c62828",
  "tram",
  "#4a6b08",
  "river_bus",
  "#006494",
  "#1a222b",
];

type LatLng = readonly [lat: number, lng: number];

function toBounds(
  places: readonly LatLng[],
): [[west: number, south: number], [east: number, north: number]] {
  const lats = places.map(([lat]) => lat);
  const lngs = places.map(([, lng]) => lng);
  return [
    [Math.min(...lngs), Math.min(...lats)],
    [Math.max(...lngs), Math.max(...lats)],
  ];
}

const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, value));

function isValidCoord(
  coord: readonly [number, number] | undefined,
): coord is readonly [number, number] {
  return (
    Array.isArray(coord) &&
    coord.length === 2 &&
    Number.isFinite(coord[0]) &&
    Number.isFinite(coord[1]) &&
    coord[0] >= -180 &&
    coord[0] <= 180 &&
    coord[1] >= -90 &&
    coord[1] <= 90
  );
}

function coordsEqual(
  a: readonly [number, number],
  b: readonly [number, number],
): boolean {
  return Math.abs(a[0] - b[0]) < 1e-7 && Math.abs(a[1] - b[1]) < 1e-7;
}

function coordKey(coord: readonly [number, number]): string {
  return `${coord[0].toFixed(5)},${coord[1].toFixed(5)}`;
}

function scaledDistSq(
  a: readonly [number, number],
  b: readonly [number, number],
): number {
  const meanLatRad = (((a[1] + b[1]) * 0.5) * Math.PI) / 180;
  const dx = (a[0] - b[0]) * Math.cos(meanLatRad);
  const dy = a[1] - b[1];
  return dx * dx + dy * dy;
}

function baseStationName(name: string): string {
  return name.replace(/\s+\((?!Bus\))[^()]+\)$/, "").trim();
}

function inferHomeboundDirection(
  firstCoords: readonly [number, number],
  lastCoords: readonly [number, number],
  firstStop: string,
  lastStop: string,
  homeCoords: readonly [number, number] | undefined,
  officeCoords: readonly [number, number] | undefined,
  homeStationName: string | undefined,
): boolean {
  if (homeStationName) {
    const baseHome = baseStationName(homeStationName);
    const firstMatches = baseStationName(firstStop) === baseHome;
    const lastMatches = baseStationName(lastStop) === baseHome;
    if (lastMatches && !firstMatches) return true;
    if (firstMatches && !lastMatches) return false;
  }

  if (!coordsEqual(firstCoords, lastCoords)) {
    if (homeCoords && officeCoords) {
      const forward =
        scaledDistSq(homeCoords, firstCoords) +
        scaledDistSq(lastCoords, officeCoords);
      const reverse =
        scaledDistSq(officeCoords, firstCoords) +
        scaledDistSq(lastCoords, homeCoords);
      if (Math.abs(reverse - forward) > 1e-12) {
        return reverse < forward;
      }
    } else if (homeCoords) {
      const toFirst = scaledDistSq(homeCoords, firstCoords);
      const toLast = scaledDistSq(homeCoords, lastCoords);
      if (Math.abs(toLast - toFirst) > 1e-12) {
        return toLast < toFirst;
      }
    } else if (officeCoords) {
      const toFirst = scaledDistSq(officeCoords, firstCoords);
      const toLast = scaledDistSq(officeCoords, lastCoords);
      if (Math.abs(toFirst - toLast) > 1e-12) {
        return toFirst < toLast;
      }
    }
  }

  return false;
}

interface StopAccum {
  name: string;
  pin: RoutePinSlot;
  role: RouteStopRole;
  coords: readonly [number, number];
}

function appendRouteFeatures(
  lines: RouteLineFeature[],
  stopsByKey: Map<string, StopAccum>,
  pin: RoutePinSlot,
  legs: readonly RouteLeg[],
  homeCoords: readonly [number, number] | undefined,
  officeCoords: readonly [number, number] | undefined,
  homeStationName: string | undefined,
  walkMins: number | undefined,
): void {
  const validHome = isValidCoord(homeCoords) ? homeCoords : undefined;
  const validOffice = isValidCoord(officeCoords) ? officeCoords : undefined;

  const validLegs = legs.filter(
    (leg): leg is RouteLeg & {
      readonly fromCoords: readonly [number, number];
      readonly toCoords: readonly [number, number];
    } => isValidCoord(leg.fromCoords) && isValidCoord(leg.toCoords),
  );

  if (validLegs.length === 0) {
    // Direct walking route when home and office share a station with no rail
    // legs, while unreachable cells (no walkMins or station) emit nothing.
    if (
      legs.length === 0 &&
      (walkMins !== undefined || homeStationName !== undefined) &&
      validHome &&
      validOffice &&
      !coordsEqual(validHome, validOffice)
    ) {
      lines.push({
        type: "Feature",
        properties: {
          kind: "walk",
          mode: "walk",
          pin,
          routeName: "Walk",
        },
        geometry: {
          type: "LineString",
          coordinates: [validHome, validOffice],
        },
      });
    }
    return;
  }

  const firstLeg = validLegs[0]!;
  const lastLeg = validLegs[validLegs.length - 1]!;
  const homebound = inferHomeboundDirection(
    firstLeg.fromCoords,
    lastLeg.toCoords,
    firstLeg.fromStop,
    lastLeg.toStop,
    validHome,
    validOffice,
    homeStationName,
  );

  const startAnchor = homebound ? validOffice : validHome;
  const endAnchor = homebound ? validHome : validOffice;

  if (startAnchor && !coordsEqual(startAnchor, firstLeg.fromCoords)) {
    lines.push({
      type: "Feature",
      properties: {
        kind: "walk",
        mode: "walk",
        pin,
        routeName: "Walk",
      },
      geometry: {
        type: "LineString",
        coordinates: [startAnchor, firstLeg.fromCoords],
      },
    });
  }

  const routeStops = new Map<
    string,
    { name: string; coords: readonly [number, number]; role: RouteStopRole }
  >();
  const registerStop = (
    name: string,
    coords: readonly [number, number],
    role: RouteStopRole,
  ) => {
    const key = coordKey(coords);
    const existing = routeStops.get(key);
    if (!existing) {
      routeStops.set(key, { name, coords, role });
      return;
    }
    // Prefer the shorter entrance station name when a platform stop shares its
    // coordinates, and keep terminal > interchange priority.
    const nextName =
      name.length < existing.name.length ? name : existing.name;
    const nextRole: RouteStopRole =
      existing.role === "terminal" || role === "terminal"
        ? "terminal"
        : "interchange";
    routeStops.set(key, { name: nextName, coords: existing.coords, role: nextRole });
  };

  for (let i = 0; i < validLegs.length; i += 1) {
    const leg = validLegs[i]!;
    const isTransit = leg.mode !== undefined;
    const isFirst = i === 0;
    const isLast = i === validLegs.length - 1;

    registerStop(
      leg.fromStop,
      leg.fromCoords,
      isFirst ? "terminal" : "interchange",
    );
    registerStop(
      leg.toStop,
      leg.toCoords,
      isLast ? "terminal" : "interchange",
    );

    if (coordsEqual(leg.fromCoords, leg.toCoords)) {
      continue;
    }

    lines.push({
      type: "Feature",
      properties: {
        kind: isTransit ? "transit" : "transfer",
        mode: leg.mode ?? "transfer",
        pin,
        routeName: leg.routeName,
      },
      geometry: {
        type: "LineString",
        coordinates: [leg.fromCoords, leg.toCoords],
      },
    });
  }

  if (endAnchor && !coordsEqual(lastLeg.toCoords, endAnchor)) {
    lines.push({
      type: "Feature",
      properties: {
        kind: "walk",
        mode: "walk",
        pin,
        routeName: "Walk",
      },
      geometry: {
        type: "LineString",
        coordinates: [lastLeg.toCoords, endAnchor],
      },
    });
  }

  for (const [key, stop] of routeStops.entries()) {
    const existing = stopsByKey.get(key);
    if (!existing) {
      stopsByKey.set(key, {
        name: stop.name,
        pin,
        role: stop.role,
        coords: stop.coords,
      });
    } else if (existing.role !== "terminal" && stop.role === "terminal") {
      stopsByKey.set(key, {
        ...existing,
        role: "terminal",
      });
    }
  }
}

/**
 * Build GeoJSON line and station stop overlays for an inspected hex journey.
 */
export function buildRouteOverlayGeoJson(
  explanation: HexExplanation | null,
): RouteOverlayGeoJson {
  if (!explanation) {
    return {
      lines: { type: "FeatureCollection", features: [] },
      stops: { type: "FeatureCollection", features: [] },
    };
  }

  const lines: RouteLineFeature[] = [];
  const stopsByKey = new Map<string, StopAccum>();

  appendRouteFeatures(
    lines,
    stopsByKey,
    "A",
    explanation.legs,
    explanation.homeCoords,
    explanation.officeCoords,
    explanation.pinAStationName ?? explanation.bestStationName,
    explanation.pinAWalkMins ?? explanation.walkMins,
  );

  if (explanation.pinBLegs) {
    appendRouteFeatures(
      lines,
      stopsByKey,
      "B",
      explanation.pinBLegs,
      explanation.homeCoords,
      explanation.pinBOfficeCoords,
      explanation.pinBStationName,
      explanation.pinBWalkMins,
    );
  }

  const stops: RouteStopFeature[] = [];
  for (const stop of stopsByKey.values()) {
    stops.push({
      type: "Feature",
      properties: {
        name: stop.name,
        pin: stop.pin,
        role: stop.role,
      },
      geometry: {
        type: "Point",
        coordinates: stop.coords,
      },
    });
  }

  return {
    lines: { type: "FeatureCollection", features: lines },
    stops: { type: "FeatureCollection", features: stops },
  };
}

function resolveTransitNetworkMode(
  mode: unknown,
): TransitNetworkMode | undefined {
  return mode === "tube" ||
    mode === "dlr" ||
    mode === "elizabeth" ||
    mode === "overground"
    ? mode
    : undefined;
}

function createPinMarkerElement(
  slot: "A" | "B",
  label: string,
): { root: HTMLDivElement; labelEl: HTMLSpanElement } {
  const root = document.createElement("div");
  root.className = `map-pin map-pin--${slot.toLowerCase()}`;

  const badge = document.createElement("span");
  badge.className = "map-pin__badge";
  badge.textContent = slot;

  const text = document.createElement("span");
  text.className = "map-pin__label";
  text.textContent = label;

  root.append(badge, text);
  return { root, labelEl: text };
}

/**
 * Manages the MapLibre GL JS instance, H3 hexagon layers, office pins,
 * hover tooltip, and click interactions.
 */
export class CommuteMapController {
  private readonly map: maplibregl.Map;
  private readonly container: HTMLElement;
  private readonly tooltipEl: HTMLDivElement;
  private readonly callbacks: MapControllerCallbacks;
  private readonly hexShapes: HexShapes;

  private mapReady = false;
  private interactionMode: MapInteractionMode = "inspect";
  private overlayMode: MapOverlayMode = "commute";
  private transitLinesVisible = false;
  private pendingHexes: Parameters<CommuteMapController["setHexData"]> | null =
    null;
  private pendingRouteOverlay: HexExplanation | null = null;
  private pendingTransitNetwork: TransitNetworkOverlay | null | undefined =
    undefined;
  private baseTransitNetwork: TransitNetworkOverlay | null = null;
  private liveStatuses: ReadonlyMap<string, LineLiveStatus> | null = null;
  private selectedHexId: string | null = null;
  private lastSelectedHexId: string | null = null;
  private hexInteractionDisabled = false;
  private hoveredHex = false;
  private hoveredTransitLine = false;
  private lastTooltipText = "";
  private tooltipWidth = 0;
  private tooltipHeight = 0;
  private cachedClearWidth: number | null = null;
  private cachedClearDetailsHidden: boolean | null = null;
  private clearWidthResizeObserver: ResizeObserver | null = null;
  private clearWidthDetailsObserver: MutationObserver | null = null;
  private observedDetailsEl: HTMLElement | null = null;
  private numbers = new Map<string, maplibregl.Marker>();
  private pinAMarker: maplibregl.Marker | null = null;
  private pinBMarker: maplibregl.Marker | null = null;
  /** Missing from the demo, whose names are part of its pictures. */
  private readonly placeNamesLayerId: string | undefined;
  private pinALabelEl: HTMLSpanElement | null = null;
  private pinBLabelEl: HTMLSpanElement | null = null;
  private attributionControl: maplibregl.AttributionControl | null = null;
  private scaleControl: maplibregl.ScaleControl | null = null;
  private compactQuery: MediaQueryList | null = null;
  private compactControls = false;
  private attributionObserver: MutationObserver | null = null;
  private attributionAutoCollapsed = false;
  private targetZoom: number | null = null;

  constructor(
    container: HTMLElement,
    pmtilesUrl: string | undefined,
    callbacks: MapControllerCallbacks,
  ) {
    this.container = container;
    this.callbacks = callbacks;

    registerPmtilesProtocol();

    const style = resolveBasemapStyle(pmtilesUrl);
    this.placeNamesLayerId = style.layers.find(
      ({ id }) => id === PLACE_NAMES_LAYER_ID,
    )?.id;
    this.map = new maplibregl.Map({
      container,
      style,
      center: LONDON_CENTER,
      zoom: LONDON_ZOOM,
      // Let a phone show the whole map, about 120 km across.
      minZoom: 7.2,
      maxZoom: 15.5,
      attributionControl: false,
    });
    this.hexShapes = new HexShapes(this.map, HEX_SOURCE_ID, FIT_LINE_ID);
    // Safari can run this before the stylesheet applies, when the container is
    // the wrong size. MapLibre skips its first resize notice, so measure again.
    if (document.readyState !== "complete") {
      window.addEventListener("load", () => this.map.resize(), { once: true });
    }

    this.tooltipEl = document.createElement("div");
    this.tooltipEl.className = "map-tooltip";
    this.tooltipEl.hidden = true;
    this.container.appendChild(this.tooltipEl);

    this.compactQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia(COMPACT_CONTROLS_MEDIA_QUERY)
        : null;
    const isCompactViewport = this.compactQuery
      ? this.compactQuery.matches
      : typeof window !== "undefined" && window.innerWidth <= 768;

    this.map.addControl(
      new maplibregl.NavigationControl({ showCompass: false }),
      "top-right",
    );
    this.mountBottomRightControls(isCompactViewport);
    this.compactQuery?.addEventListener?.(
      "change",
      this.handleCompactQueryChange,
    );

    // Wait for the style only. "load" also waits for every basemap tile, so one
    // stalled request would hide the hexes. MapLibre loads an inline style on a
    // later frame, so this listener cannot miss the event.
    this.map.once("style.load", () => {
      this.setupHexLayers();
      this.mapReady = true;
      if (this.pendingHexes) {
        this.setHexData(...this.pendingHexes);
        this.pendingHexes = null;
      }
      if (this.pendingRouteOverlay) {
        this.setRouteOverlay(this.pendingRouteOverlay);
        this.pendingRouteOverlay = null;
      }
      if (this.pendingTransitNetwork !== undefined) {
        this.setTransitNetwork(this.pendingTransitNetwork);
        this.pendingTransitNetwork = undefined;
      }
      this.updateSelectedHex();
    });

    this.map.on("webglcontextrestored", () =>
      this.map.once("style.load", () => this.hexShapes.restore()),
    );

    if (typeof ResizeObserver !== "undefined") {
      this.clearWidthResizeObserver = new ResizeObserver(() => {
        this.invalidateClearWidth();
      });
      this.clearWidthResizeObserver.observe(this.container);
    }

    this.map.on("resize", () => {
      this.invalidateClearWidth();
      this.callbacks.onResize?.();
    });
    this.map.on("moveend", () => (this.targetZoom = null));
    this.map.on("movestart", ({ originalEvent }) => {
      if (originalEvent) this.callbacks.onUserMove?.();
    });

    this.map.on("click", (event) => {
      if (this.interactionMode === "drop_a") {
        this.callbacks.onPinDropped("A", event.lngLat.lng, event.lngLat.lat);
        return;
      }
      if (this.interactionMode === "drop_b") {
        this.callbacks.onPinDropped("B", event.lngLat.lng, event.lngLat.lat);
        return;
      }

      if (!this.mapReady) {
        return;
      }
      const features = this.map.queryRenderedFeatures(event.point, {
        layers: [HEX_FILL_LAYER_ID],
      });
      const hex = this.findHex(features);
      if (hex) {
        this.callbacks.onHexClick(hex.h3Index);
      }
    });
  }

  public setInteractionMode(mode: MapInteractionMode): void {
    this.interactionMode = mode;
    const canvas = this.map.getCanvas();
    if (mode === "drop_a" || mode === "drop_b") {
      canvas.style.cursor = "crosshair";
      this.hideTooltip();
    } else {
      canvas.style.cursor = "";
    }
  }

  public setOverlayMode(mode: MapOverlayMode): void {
    this.overlayMode = mode;
    // Tell the areas which figures the colours will read, so that only the
    // values that change since are sent, before the new colours are set.
    this.hexShapes.setColourKeys(getHexColourKeys(mode));
    if (!this.mapReady) {
      return;
    }
    this.map.setPaintProperty(
      HEX_FILL_LAYER_ID,
      "fill-color",
      getHexFillColorExpression(mode),
    );
    this.map.setPaintProperty(
      HEX_FILL_LAYER_ID,
      "fill-opacity",
      getHexFillOpacityExpression(mode),
    );
  }

  /** Disable hex hover and clicks while stale areas stay drawn during loading. */
  public setHexInteractionDisabled(disabled: boolean): void {
    this.hexInteractionDisabled = disabled;
    if (disabled && this.hoveredHex) {
      this.hideTooltip();
      if (this.interactionMode === "inspect") {
        this.map.getCanvas().style.cursor = "";
      }
    }
  }

  /** Show these areas, with a line round those that fit if asked to. */
  public setHexData(
    hexes: readonly HexFeatureProperties[],
    isOutlined = false,
  ): void {
    const wasVisible = !this.tooltipEl.hidden;
    this.hideTooltip();
    if (!this.mapReady) {
      this.pendingHexes = [hexes, isOutlined];
      return;
    }
    if (wasVisible && this.interactionMode === "inspect") {
      this.map.getCanvas().style.cursor = "";
    }
    this.hexShapes.update(hexes, isOutlined);
    this.updateSelectedHex();
  }

  public setSelectedHex(h3Index: string | null): void {
    this.selectedHexId = h3Index;
    this.invalidateClearWidth();
    this.updateSelectedHex();
  }

  public setRouteOverlay(explanation: HexExplanation | null): void {
    this.invalidateClearWidth();
    if (!this.mapReady) {
      this.pendingRouteOverlay = explanation;
      return;
    }
    const overlay = buildRouteOverlayGeoJson(explanation);
    const linesSource = this.map.getSource(ROUTE_LINES_SOURCE_ID) as
      | GeoJSONSource
      | undefined;
    if (linesSource) {
      linesSource.setData(
        overlay.lines as unknown as Parameters<GeoJSONSource["setData"]>[0],
      );
    }
    const stopsSource = this.map.getSource(ROUTE_STOPS_SOURCE_ID) as
      | GeoJSONSource
      | undefined;
    if (stopsSource) {
      stopsSource.setData(
        overlay.stops as unknown as Parameters<GeoJSONSource["setData"]>[0],
      );
    }
  }

  public setTransitNetwork(overlay: TransitNetworkOverlay | null): void {
    this.baseTransitNetwork = overlay;
    if (!this.mapReady) {
      this.pendingTransitNetwork = overlay;
      return;
    }
    const resolved = overlay ?? EMPTY_TRANSIT_NETWORK;
    const linesSource = this.map.getSource(TRANSIT_NETWORK_LINES_SOURCE_ID) as
      | GeoJSONSource
      | undefined;
    if (linesSource) {
      linesSource.setData(
        this.buildTransitLinesData(resolved) as unknown as Parameters<
          GeoJSONSource["setData"]
        >[0],
      );
    }
    const stationsSource = this.map.getSource(
      TRANSIT_NETWORK_STATIONS_SOURCE_ID,
    ) as GeoJSONSource | undefined;
    if (stationsSource) {
      stationsSource.setData(
        resolved.stations as unknown as Parameters<GeoJSONSource["setData"]>[0],
      );
    }
  }

  public setLiveStatuses(
    statuses: ReadonlyMap<string, LineLiveStatus> | null,
  ): void {
    this.liveStatuses = statuses && statuses.size > 0 ? statuses : null;
    if (!this.mapReady || !this.baseTransitNetwork) {
      return;
    }
    const linesSource = this.map.getSource(TRANSIT_NETWORK_LINES_SOURCE_ID) as
      | GeoJSONSource
      | undefined;
    if (linesSource) {
      linesSource.setData(
        this.buildTransitLinesData(
          this.baseTransitNetwork,
        ) as unknown as Parameters<GeoJSONSource["setData"]>[0],
      );
    }
  }

  public setTransitLinesVisible(visible: boolean): void {
    this.transitLinesVisible = visible;
    if (!visible && this.hoveredTransitLine) {
      this.hoveredTransitLine = false;
      if (!this.hoveredHex) {
        if (this.interactionMode === "inspect") {
          this.map.getCanvas().style.cursor = "";
        }
        this.hideTooltip();
      }
    }
    if (!this.mapReady) {
      return;
    }
    const visibility = visible ? "visible" : "none";
    for (const layerId of [
      TRANSIT_NETWORK_CASING_LAYER_ID,
      TRANSIT_NETWORK_LINES_LAYER_ID,
      TRANSIT_NETWORK_STATIONS_LAYER_ID,
    ]) {
      this.map.setLayoutProperty(layerId, "visibility", visibility);
    }
  }

  public setPins(pinA: PinInput, pinB: PinInput | null): void {
    if (this.pinAMarker && this.pinALabelEl) {
      this.pinAMarker.setLngLat([pinA.lng, pinA.lat]);
      if (this.pinALabelEl.textContent !== pinA.label) {
        this.pinALabelEl.textContent = pinA.label;
      }
    } else {
      const { root, labelEl } = createPinMarkerElement("A", pinA.label);
      this.pinALabelEl = labelEl;
      this.pinAMarker = new maplibregl.Marker({
        element: root,
        anchor: "bottom",
      })
        .setLngLat([pinA.lng, pinA.lat])
        .addTo(this.map);
    }

    if (!pinB) {
      if (this.pinBMarker) {
        this.pinBMarker.remove();
        this.pinBMarker = null;
        this.pinBLabelEl = null;
      }
      return;
    }

    if (this.pinBMarker && this.pinBLabelEl) {
      this.pinBMarker.setLngLat([pinB.lng, pinB.lat]);
      if (this.pinBLabelEl.textContent !== pinB.label) {
        this.pinBLabelEl.textContent = pinB.label;
      }
    } else {
      const { root, labelEl } = createPinMarkerElement("B", pinB.label);
      this.pinBLabelEl = labelEl;
      this.pinBMarker = new maplibregl.Marker({
        element: root,
        anchor: "bottom",
      })
        .setLngLat([pinB.lng, pinB.lat])
        .addTo(this.map);
    }
  }

  /** Number these areas in order, and fill in the one that is open. */
  public setNumbers(
    hexIds: readonly string[],
    onPick: (h3Index: string) => void,
  ): void {
    // This runs for every change, and the list often stays the same.
    if (hexIds.join() !== [...this.numbers.keys()].join()) {
      this.numbers.forEach((marker) => marker.remove());
      this.numbers = new Map(
        hexIds.map((h3Index, i) => {
          const element = document.createElement("div");
          element.className = "map-number";
          element.textContent = String(i + 1);
          // The list gives keys and screen readers the same areas.
          element.ariaHidden = "true";
          // Put the better of two that overlap on top.
          element.style.zIndex = String(hexIds.length - i);
          element.addEventListener("click", (event) => {
            // The map would open whichever area is under the pointer.
            event.stopPropagation();
            onPick(h3Index);
          });
          const [lat, lng] = getHexCenter(h3Index);
          const marker = new maplibregl.Marker({ element });
          return [h3Index, marker.setLngLat([lng, lat]).addTo(this.map)];
        }),
      );
    }
    this.numbers.forEach((marker, h3Index) =>
      marker
        .getElement()
        .classList.toggle("is-selected", h3Index === this.selectedHexId),
    );
  }

  public getNumbered(): (readonly [lat: number, lng: number])[] {
    return [...this.numbers.keys()].map((h3Index) => getHexCenter(h3Index));
  }

  public flyTo(lng: number, lat: number, zoom?: number): void {
    const target = zoom ?? Math.max(this.map.getZoom(), 10.6);
    this.map.easeTo({
      center: [lng, lat],
      zoom: target,
      duration: 420,
    });
    this.targetZoom = target;
  }

  public getView(): MapViewpoint {
    const { lng, lat } = this.map.getCenter();
    return { center: [lng, lat], zoom: this.map.getZoom() };
  }

  public moveTo(view: MapViewpoint): void {
    this.map.easeTo({ ...view, duration: PHONE_MOVE_MS });
  }

  /**
   * Zoom in around an area that was tapped, until its neighbours are easy to
   * tap too. Keep it in the middle third of the strip, but leaning away from
   * the workplaces to show more of the way there.
   */
  public zoomToArea(
    [lat, lng]: LatLng,
    workplaces: readonly LatLng[],
    { top, bottom }: MapStrip,
  ): void {
    const { clientWidth, clientHeight } = this.map.getContainer();
    const zoom = Math.max(TAP_ZOOM, this.map.getZoom());
    const area = this.map.project([lng, lat]);
    const [[west, south], [east, north]] = toBounds(workplaces);
    const work = this.map.project([(west + east) / 2, (south + north) / 2]);
    const scale = 2 ** (zoom - this.map.getZoom());
    const lean = (distance: number, size: number) =>
      clamp((distance * scale) / 2, -size / 6, size / 6);
    this.map.easeTo({
      center: [lng, lat],
      zoom,
      offset: [
        lean(area.x - work.x, clientWidth),
        (top + bottom - clientHeight) / 2 + lean(area.y - work.y, bottom - top),
      ],
      duration: PHONE_MOVE_MS,
    });
  }

  /** Show all of these places in the strip, such as an area and its route. */
  public fitPlaces(places: readonly LatLng[], { top, bottom }: MapStrip): void {
    const camera = this.map.cameraForBounds(toBounds(places), {
      // Leave room for the workplace label, which is centred above its pin.
      padding: {
        top: top + 50,
        bottom: this.map.getContainer().clientHeight - bottom + 30,
        left: 52,
        right: 52,
      },
      maxZoom: 13,
    });
    if (camera) this.map.easeTo({ ...camera, duration: PHONE_MOVE_MS });
  }

  /**
   * Pan just far enough to show an area in the strip, if it isn't already.
   * Return false during another move, which this would cut short.
   */
  public slideIntoStrip(
    [lat, lng]: LatLng,
    { top, bottom }: MapStrip,
  ): boolean {
    if (this.map.isMoving()) return false;
    const { x, y } = this.map.project([lng, lat]);
    const { clientWidth } = this.map.getContainer();
    const dx = x - clamp(x, 48, clientWidth - 48);
    const dy = y - clamp(y, top + 28, bottom - 28);
    if (dx || dy) this.map.panBy([dx, dy], { duration: 200 });
    return true;
  }

  /**
   * Pan, and zoom out if needed, so an opening panel hides nothing in view.
   *
   * Args:
   *   required: Places as [lat, lng] to show even if they were off the map.
   *   others: Places to keep in view, ignored if already off the map.
   *   covered: Pixels covered by panels on each side of the map.
   */
  public keepInView(
    required: readonly (readonly [number, number])[],
    others: readonly (readonly [number, number])[],
    covered: { top: number; right: number; bottom: number; left: number },
  ): void {
    const { clientWidth, clientHeight } = this.map.getContainer();
    const inside = (
      [lat, lng]: readonly [number, number],
      { top, right, bottom, left }: typeof covered,
    ) => {
      const { x, y } = this.map.project([lng, lat]);
      // Allow for rounding, as the last move can leave a place on the edge.
      return (
        x >= left - 1 &&
        x <= clientWidth - right + 1 &&
        y >= top - 1 &&
        y <= clientHeight - bottom + 1
      );
    };
    const places = [
      ...required,
      ...others.filter((place) =>
        inside(place, { top: 0, right: 0, bottom: 0, left: 0 }),
      ),
    ];
    // Leave room for the workplace label, which is centred above its pin, but
    // less where only a narrow strip of map shows.
    const side = Math.min(64, (clientWidth - covered.left - covered.right) / 3);
    const padding = {
      top: covered.top + 56,
      right: covered.right + side,
      bottom: covered.bottom + 24,
      left: covered.left + side,
    };
    // Replace a move already under way, which centres places behind panels.
    if (
      places.length === 0 ||
      (!this.map.isMoving() &&
        places.every((place) => inside(place, padding)))
    ) {
      return;
    }
    // Part-way through a move, the current zoom is not the one asked for.
    const maxZoom =
      (this.map.isMoving() && this.targetZoom) || this.map.getZoom();
    this.map.fitBounds(toBounds(places), {
      padding,
      maxZoom,
      linear: true,
      duration: 420,
    });
    this.targetZoom = maxZoom;
  }

  public dispose(): void {
    this.compactQuery?.removeEventListener?.(
      "change",
      this.handleCompactQueryChange,
    );
    this.disconnectAttributionObserver();
    this.clearWidthResizeObserver?.disconnect();
    this.clearWidthResizeObserver = null;
    this.clearWidthDetailsObserver?.disconnect();
    this.clearWidthDetailsObserver = null;
    this.observedDetailsEl = null;
    this.pinAMarker?.remove();
    this.pinBMarker?.remove();
    this.tooltipEl.remove();
    this.map.remove();
  }

  private readonly handleCompactQueryChange = (
    event: MediaQueryListEvent,
  ): void => {
    const nextCompact =
      typeof event?.matches === "boolean"
        ? event.matches
        : Boolean(this.compactQuery?.matches);
    if (nextCompact === this.compactControls) {
      return;
    }
    this.mountBottomRightControls(nextCompact);
  };

  private mountBottomRightControls(compact: boolean): void {
    this.compactControls = compact;
    this.disconnectAttributionObserver();
    if (this.attributionControl) {
      this.map.removeControl(this.attributionControl);
    }
    if (this.scaleControl) {
      this.map.removeControl(this.scaleControl);
    }

    this.attributionControl = new maplibregl.AttributionControl({
      compact,
      // In between, the longer line would run further under the buttons beside
      // it.
      customAttribution:
        compact || window.innerWidth >= 1100 ? MADE_BY_HTML : undefined,
    });
    this.map.addControl(this.attributionControl, "bottom-right");
    if (compact) {
      this.scheduleCompactAttributionCollapse();
    }

    this.scaleControl = new maplibregl.ScaleControl({
      maxWidth: compact ? 72 : 110,
      unit: "metric",
    });
    this.map.addControl(this.scaleControl, "bottom-right");
  }

  private disconnectAttributionObserver(): void {
    if (this.attributionObserver) {
      this.attributionObserver.disconnect();
      this.attributionObserver = null;
    }
  }

  private collapseCompactAttributionOnce(): boolean {
    if (this.attributionAutoCollapsed) {
      return true;
    }
    const attrib = this.container.querySelector<HTMLElement>(
      ".maplibregl-ctrl-attrib.maplibregl-compact",
    );
    if (!attrib) {
      return false;
    }
    attrib.classList.remove("maplibregl-compact-show");
    attrib.removeAttribute("open");
    this.attributionAutoCollapsed = true;
    this.disconnectAttributionObserver();
    return true;
  }

  private scheduleCompactAttributionCollapse(): void {
    this.attributionAutoCollapsed = false;
    this.disconnectAttributionObserver();
    if (this.collapseCompactAttributionOnce()) {
      return;
    }
    if (typeof MutationObserver !== "undefined") {
      this.attributionObserver = new MutationObserver(() => {
        this.collapseCompactAttributionOnce();
      });
      this.attributionObserver.observe(this.container, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["class", "open"],
      });
    }
  }

  private setupHexLayers(): void {
    this.map.addSource(HEX_SOURCE_ID, {
      type: "vector",
      tiles: [HEX_TILES_URL],
    });

    // Keep place names above the colours and lines, which would wash them out.
    const addUnderNames = (layer: AddLayerObject): void => {
      this.map.addLayer(layer, this.placeNamesLayerId);
    };
    addUnderNames({
      id: HEX_FILL_LAYER_ID,
      type: "fill",
      source: HEX_SOURCE_ID,
      "source-layer": HEX_TILE_LAYER,
      paint: {
        "fill-color": getHexFillColorExpression(this.overlayMode),
        "fill-opacity": getHexFillOpacityExpression(this.overlayMode),
        "fill-outline-color": getHexOutlineColorExpression(),
        "fill-color-transition": { duration: 280, delay: 0 },
        "fill-opacity-transition": { duration: 240, delay: 0 },
      },
    });

    this.map.addSource(FIT_LINE_ID, {
      type: "vector",
      tiles: [FIT_LINE_TILES_URL],
    });
    addUnderNames({
      id: FIT_LINE_ID,
      type: "line",
      source: FIT_LINE_ID,
      "source-layer": FIT_LINE_TILE_LAYER,
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": FIT_LINE_COLOUR,
        "line-width": [
          "interpolate",
          ["linear"],
          ["zoom"],
          8,
          0.5,
          10.5,
          1.3,
          13,
          2,
        ],
      },
    });

    const transitVisibility = this.transitLinesVisible ? "visible" : "none";

    this.map.addSource(TRANSIT_NETWORK_LINES_SOURCE_ID, {
      type: "geojson",
      data: {
        type: "FeatureCollection",
        features: [],
      },
    });

    this.map.addSource(TRANSIT_NETWORK_STATIONS_SOURCE_ID, {
      type: "geojson",
      data: {
        type: "FeatureCollection",
        features: [],
      },
    });

    addUnderNames({
      id: TRANSIT_NETWORK_CASING_LAYER_ID,
      type: "line",
      source: TRANSIT_NETWORK_LINES_SOURCE_ID,
      layout: {
        "line-cap": "round",
        "line-join": "round",
        visibility: transitVisibility,
      },
      paint: {
        "line-color": [
          "match",
          ["get", "liveSeverity"],
          "severe",
          "#fca5a5",
          "minor",
          "#fcd34d",
          "#ffffff",
        ],
        "line-width": [
          "interpolate",
          ["linear"],
          ["zoom"],
          9,
          ["case", IS_NATIONAL_RAIL, 1.9, 2.8],
          12,
          ["case", IS_NATIONAL_RAIL, 2.9, 4.4],
          15,
          ["case", IS_NATIONAL_RAIL, 3.8, 5.8],
        ],
        "line-opacity": 0.78,
      },
    });

    addUnderNames({
      id: TRANSIT_NETWORK_LINES_LAYER_ID,
      type: "line",
      source: TRANSIT_NETWORK_LINES_SOURCE_ID,
      layout: {
        "line-cap": "round",
        "line-join": "round",
        visibility: transitVisibility,
      },
      paint: {
        "line-color": ["get", "color"],
        "line-width": [
          "interpolate",
          ["linear"],
          ["zoom"],
          9,
          ["case", IS_NATIONAL_RAIL, 0.8, 1.5],
          12,
          ["case", IS_NATIONAL_RAIL, 1.4, 2.6],
          15,
          ["case", IS_NATIONAL_RAIL, 2, 3.6],
        ],
        "line-opacity": 0.9,
      },
    });

    addUnderNames({
      id: TRANSIT_NETWORK_STATIONS_LAYER_ID,
      type: "circle",
      source: TRANSIT_NETWORK_STATIONS_SOURCE_ID,
      minzoom: 11,
      layout: {
        visibility: transitVisibility,
      },
      paint: {
        "circle-radius": [
          "interpolate",
          ["linear"],
          ["zoom"],
          11,
          2.2,
          14,
          3.8,
        ],
        "circle-color": "#ffffff",
        "circle-stroke-color": ["get", "color"],
        "circle-stroke-width": 1.5,
        "circle-opacity": 0.95,
        "circle-stroke-opacity": 0.92,
      },
    });

    this.map.addSource(HEX_SELECTED_SOURCE_ID, {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });

    this.map.addLayer({
      id: HEX_SELECTED_LAYER_ID,
      type: "line",
      source: HEX_SELECTED_SOURCE_ID,
      paint: {
        "line-color": "#111827",
        "line-width": 2.8,
      },
    });

    this.map.addSource(ROUTE_LINES_SOURCE_ID, {
      type: "geojson",
      data: {
        type: "FeatureCollection",
        features: [],
      },
    });

    this.map.addSource(ROUTE_STOPS_SOURCE_ID, {
      type: "geojson",
      data: {
        type: "FeatureCollection",
        features: [],
      },
    });

    this.map.addLayer({
      id: ROUTE_WALKS_CASING_LAYER_ID,
      type: "line",
      source: ROUTE_LINES_SOURCE_ID,
      filter: ["!=", ["get", "kind"], "transit"],
      layout: {
        "line-cap": "round",
        "line-join": "round",
      },
      paint: {
        "line-color": "#ffffff",
        "line-width": 4.4,
        "line-opacity": 0.8,
      },
    });

    this.map.addLayer({
      id: ROUTE_WALKS_LAYER_ID,
      type: "line",
      source: ROUTE_LINES_SOURCE_ID,
      filter: ["!=", ["get", "kind"], "transit"],
      layout: {
        "line-cap": "round",
        "line-join": "round",
      },
      paint: {
        "line-color": "#475569",
        "line-width": 2.6,
        "line-dasharray": [2, 2],
        "line-opacity": 0.92,
      },
    });

    this.map.addLayer({
      id: ROUTE_LINES_CASING_LAYER_ID,
      type: "line",
      source: ROUTE_LINES_SOURCE_ID,
      filter: ["==", ["get", "kind"], "transit"],
      layout: {
        "line-cap": "round",
        "line-join": "round",
      },
      paint: {
        "line-color": "#ffffff",
        "line-width": 6.4,
        "line-opacity": 0.9,
      },
    });

    this.map.addLayer({
      id: ROUTE_LINES_LAYER_ID,
      type: "line",
      source: ROUTE_LINES_SOURCE_ID,
      filter: [
        "all",
        ["==", ["get", "kind"], "transit"],
        ["==", ["get", "pin"], "A"],
      ],
      layout: {
        "line-cap": "round",
        "line-join": "round",
      },
      paint: {
        "line-color": TRANSIT_MODE_COLOR_EXPRESSION,
        "line-width": 3.8,
        "line-opacity": 0.96,
      },
    });

    this.map.addLayer({
      id: ROUTE_LINES_PIN_B_LAYER_ID,
      type: "line",
      source: ROUTE_LINES_SOURCE_ID,
      filter: [
        "all",
        ["==", ["get", "kind"], "transit"],
        ["==", ["get", "pin"], "B"],
      ],
      layout: {
        "line-cap": "butt",
        "line-join": "round",
      },
      paint: {
        "line-color": "#8c2f4b",
        "line-width": 3.2,
        "line-dasharray": [4, 2],
        "line-opacity": 0.95,
      },
    });

    this.map.addLayer({
      id: ROUTE_STOPS_LAYER_ID,
      type: "circle",
      source: ROUTE_STOPS_SOURCE_ID,
      paint: {
        "circle-radius": [
          "case",
          ["==", ["get", "role"], "terminal"],
          5.5,
          4.5,
        ],
        "circle-color": [
          "case",
          ["==", ["get", "pin"], "B"],
          "#8c2f4b",
          "#1a222b",
        ],
        "circle-stroke-color": "#ffffff",
        "circle-stroke-width": 2,
      },
    });

    this.map.on(
      "mousemove",
      TRANSIT_NETWORK_LINES_LAYER_ID,
      (event: MapLayerMouseEvent) => {
        if (this.interactionMode !== "inspect" || !this.transitLinesVisible) {
          return;
        }
        const hexHits = this.map.queryRenderedFeatures(event.point, {
          layers: [HEX_FILL_LAYER_ID],
        });
        if (this.findHex(hexHits)) {
          this.hoveredTransitLine = false;
          return;
        }
        const feature = event.features?.[0];
        if (!feature || !feature.properties) {
          return;
        }
        this.hoveredTransitLine = true;
        const canvas = this.map.getCanvas();
        if (canvas.style.cursor !== "pointer") {
          canvas.style.cursor = "pointer";
        }
        this.renderTransitLineTooltip(
          event.point.x,
          event.point.y,
          feature.properties,
        );
      },
    );

    this.map.on("mouseleave", TRANSIT_NETWORK_LINES_LAYER_ID, () => {
      this.hoveredTransitLine = false;
      if (this.hoveredHex) {
        return;
      }
      if (this.interactionMode === "inspect") {
        this.map.getCanvas().style.cursor = "";
      }
      this.hideTooltip();
    });

    this.map.on("mousemove", HEX_FILL_LAYER_ID, (event: MapLayerMouseEvent) => {
      if (this.interactionMode !== "inspect") {
        return;
      }
      const hex = this.findHex(event.features);
      if (!hex) {
        if (this.hoveredHex) this.leaveHex();
        return;
      }
      this.hoveredHex = true;
      const canvas = this.map.getCanvas();
      if (canvas.style.cursor !== "pointer") {
        canvas.style.cursor = "pointer";
      }
      this.renderTooltip(
        event.point.x,
        event.point.y,
        hex,
        this.getHoveredDisruptedLineSuffix(event.point),
      );
    });

    this.map.on("mouseleave", HEX_FILL_LAYER_ID, () => this.leaveHex());
  }

  private leaveHex(): void {
    this.hoveredHex = false;
    if (this.hoveredTransitLine) {
      return;
    }
    if (this.interactionMode === "inspect") {
      this.map.getCanvas().style.cursor = "";
    }
    this.hideTooltip();
  }

  /** Find the area under the pointer, as hidden ones are still on the map. */
  private findHex(
    features: MapLayerMouseEvent["features"],
  ): HexFeatureProperties | undefined {
    if (this.hexInteractionDisabled) {
      return undefined;
    }
    return features
      ?.map((feature) =>
        typeof feature.id === "number"
          ? this.hexShapes.getById(feature.id)
          : this.hexShapes.get(feature.properties?.h3Index),
      )
      .find((hex) => hex !== undefined);
  }

  private hideTooltip(): void {
    this.hoveredHex = false;
    this.hoveredTransitLine = false;
    this.tooltipEl.hidden = true;
    this.lastTooltipText = "";
  }

  private updateSelectedHex(): void {
    if (!this.mapReady) {
      return;
    }
    const activeId = this.hexShapes.get(this.selectedHexId)?.h3Index ?? null;
    if (activeId === this.lastSelectedHexId) {
      return;
    }
    this.lastSelectedHexId = activeId;
    const source = this.map.getSource(HEX_SELECTED_SOURCE_ID) as
      | GeoJSONSource
      | undefined;
    if (!source) {
      return;
    }
    const ring = activeId ? this.hexShapes.getBoundary(activeId) : undefined;
    source.setData({
      type: "FeatureCollection",
      features: ring
        ? [
            {
              type: "Feature",
              properties: { h3Index: activeId },
              geometry: { type: "Polygon", coordinates: [ring] },
            },
          ]
        : [],
    });
  }

  private buildTransitLinesData(
    overlay: TransitNetworkOverlay,
  ): TransitLineFeatureCollection {
    if (!this.liveStatuses || this.liveStatuses.size === 0) {
      return overlay.lines;
    }
    return {
      type: "FeatureCollection",
      features: overlay.lines.features.map((feature) => {
        const status = matchLineLiveStatus(
          feature.properties.lineName,
          feature.properties.mode,
          this.liveStatuses,
        );
        if (!status) {
          return feature;
        }
        return {
          ...feature,
          properties: {
            ...feature.properties,
            liveSeverity: status.severity,
          },
        };
      }),
    };
  }

  private getHoveredDisruptedLineSuffix(
    point: MapLayerMouseEvent["point"],
  ): string {
    if (
      !this.transitLinesVisible ||
      !this.liveStatuses ||
      this.liveStatuses.size === 0
    ) {
      return "";
    }
    const hits = this.map.queryRenderedFeatures(point, {
      layers: [TRANSIT_NETWORK_LINES_LAYER_ID],
    });
    for (const hit of hits) {
      const lineName = hit?.properties?.lineName;
      if (typeof lineName !== "string" || lineName.trim().length === 0) {
        continue;
      }
      const status = matchLineLiveStatus(
        lineName,
        resolveTransitNetworkMode(hit.properties?.mode),
        this.liveStatuses,
      );
      if (status && status.severity !== "good") {
        return ` \u00b7 ${status.lineName}: ${status.statusDescription}`;
      }
    }
    return "";
  }

  private renderTransitLineTooltip(
    x: number,
    y: number,
    props: Record<string, unknown>,
  ): void {
    const rawLineName =
      typeof props.lineName === "string" ? props.lineName.trim() : "";
    if (!rawLineName) {
      this.hideTooltip();
      return;
    }
    const status = matchLineLiveStatus(
      rawLineName,
      resolveTransitNetworkMode(props.mode),
      this.liveStatuses,
    );
    const displayName =
      /^(?:DLR|Tram|River Bus|National Rail)$|\bline$/i.test(rawLineName)
        ? rawLineName
        : `${rawLineName} line`;
    const liveStatusText = status?.statusDescription ?? "";
    const nextText = liveStatusText
      ? `${displayName} \u00b7 ${liveStatusText}`
      : displayName;
    this.showTooltip(x, y, [nextText]);
  }

  /** Show a label beside the pointer, with every second part in bold. */
  private showTooltip(x: number, y: number, parts: readonly string[]): void {
    const nextText = parts.join("");
    if (nextText !== this.lastTooltipText) {
      this.tooltipEl.replaceChildren(
        ...parts.map((part, index) => {
          if (index % 2 === 0) return part;
          const bold = document.createElement("strong");
          bold.textContent = part;
          return bold;
        }),
      );
      this.lastTooltipText = nextText;
      this.tooltipEl.hidden = false;
      this.tooltipWidth = this.tooltipEl.offsetWidth;
      this.tooltipHeight = this.tooltipEl.offsetHeight;
    }

    const pad = 14;
    const maxX = Math.max(
      pad,
      this.getClearWidth() - this.tooltipWidth - pad,
    );
    const clampedX = Math.min(x + pad, maxX);
    const clampedY = Math.max(pad, y - this.tooltipHeight - 8);
    this.tooltipEl.style.transform = `translate3d(${clampedX}px, ${clampedY}px, 0)`;
  }

  private invalidateClearWidth(): void {
    this.cachedClearWidth = null;
  }

  private observeDetailsForClearWidth(details: HTMLElement | null): void {
    if (this.observedDetailsEl) {
      this.clearWidthResizeObserver?.unobserve?.(this.observedDetailsEl);
    }
    this.clearWidthDetailsObserver?.disconnect();
    this.clearWidthDetailsObserver = null;
    this.observedDetailsEl = details;
    this.cachedClearWidth = null;
    if (!details) return;
    this.clearWidthResizeObserver?.observe(details);
    if (typeof MutationObserver !== "undefined") {
      this.clearWidthDetailsObserver = new MutationObserver(() => {
        this.invalidateClearWidth();
      });
      this.clearWidthDetailsObserver.observe(details, {
        attributes: true,
        attributeFilter: ["hidden", "class", "style"],
      });
    }
  }

  /** Measure the map up to an area's details, if they are at its right. */
  private getClearWidth(): number {
    const details = this.observedDetailsEl?.isConnected
      ? this.observedDetailsEl
      : document.getElementById("inspector-card");
    if (details !== this.observedDetailsEl) {
      this.observeDetailsForClearWidth(details);
    }
    const hidden = !details || Boolean(details.hidden);
    if (hidden !== this.cachedClearDetailsHidden) {
      this.cachedClearDetailsHidden = hidden;
      this.cachedClearWidth = null;
    }
    if (this.cachedClearWidth !== null) {
      return this.cachedClearWidth;
    }
    const width = this.container.clientWidth;
    if (hidden) {
      this.cachedClearWidth = width;
      return width;
    }
    const left =
      details.getBoundingClientRect().left -
      this.container.getBoundingClientRect().left;
    const clear = left > width / 2 ? left : width;
    this.cachedClearWidth = clear;
    return clear;
  }

  private renderTooltip(
    x: number,
    y: number,
    hex: HexFeatureProperties,
    lineStatusSuffix = "",
  ): void {
    const { activeMins, bestStationName: station, walkMins } = hex;
    const minsText = formatCommuteMins(
      activeMins >= 0 ? activeMins : null,
      hex.scheduledMins >= 0 ? hex.scheduledMins : null,
    );
    const rentLabel = `Rent (${formatRentBedroomShortLabel(hex.rentBedrooms)})`;
    const rentText = formatHousing(hex.medianRentGbp, "/mo");
    const figures = [minsText, `${rentLabel} ${rentText}`];
    if (this.overlayMode === "crime") {
      const crimeText =
        hex.crimeRatePer1k > 0
          ? `${hex.crimeRatePer1k.toFixed(1)}/1k`
          : "No data";
      figures.unshift(`Crime ${crimeText}`);
    } else if (this.overlayMode === "total") {
      const total = hex.totalGbp;
      if (total >= 0) {
        figures.unshift(
          `Total ${total > 0 ? `${hex.totalUpTo ? "up to " : ""}${formatHousing(total, "/mo")}` : "not known"}`,
        );
      }
    } else if (this.overlayMode === "fragility") {
      const fragilityText =
        hex.fragilityMins >= 0
          ? `+${hex.fragilityMins}m on a bad day`
          : "No data";
      figures.unshift(`Delay risk: ${fragilityText}`);
    } else if (isAspect(this.overlayMode)) {
      const { read } = ASPECT_SCALES[this.overlayMode];
      figures.unshift(
        read(hex.aspect ?? -1, hex.schoolKey ?? DEFAULT_SCHOOL_KEY),
      );
    } else if (this.overlayMode === "rent") {
      figures.reverse();
    }
    figures.push(`Sale ${formatHousing(hex.medianPriceKGbp, "k")}`);
    const place = namePlace(hex.h3Index, station) ?? "";
    const stop =
      nameStop(station, place) ??
      (isBusStop(station) ? "Bus stop" : "Station");
    const access =
      station && walkMins !== undefined && walkMins >= 0
        ? `\n${stop}: ${walkMins} min ${hex.accessMode ?? "walk"}`
        : "";
    this.showTooltip(x, y, [
      "",
      place,
      place && `${access}\n`,
      figures[0]!,
      ["", ...figures.slice(1)].join(" \u00b7 ") + lineStatusSuffix,
    ]);
  }
}
