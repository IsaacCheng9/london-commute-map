import maplibregl, {
  type GeoJSONSource,
  type MapLayerMouseEvent,
} from "maplibre-gl";
import { formatHousing } from "../ui/housing";
import type { PinInput } from "../worker/types";
import {
  getHexFillColorExpression,
  getHexFillOpacityExpression,
  getHexOutlineColorExpression,
  type HexFeatureCollection,
  type MapOverlayMode,
} from "./hexLayer";
import { registerPmtilesProtocol, resolveBasemapStyle } from "./style";

export type MapInteractionMode = "inspect" | "drop_a" | "drop_b";

export interface MapControllerCallbacks {
  readonly onHexClick: (h3Index: string) => void;
  readonly onPinDropped: (slot: "A" | "B", lng: number, lat: number) => void;
}

const HEX_SOURCE_ID = "commute-hexes";
const HEX_FILL_LAYER_ID = "commute-hexes-fill";
const HEX_HOVER_LAYER_ID = "commute-hexes-hover";
const HEX_SELECTED_LAYER_ID = "commute-hexes-selected";

const LONDON_CENTER: [number, number] = [-0.118, 51.515];
const LONDON_ZOOM = 10.1;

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

  private mapReady = false;
  private interactionMode: MapInteractionMode = "inspect";
  private overlayMode: MapOverlayMode = "commute";
  private pendingGeoJson: HexFeatureCollection | null = null;
  private selectedHexId: string | null = null;
  private hoveredHexId: string | null = null;
  private pinAMarker: maplibregl.Marker | null = null;
  private pinBMarker: maplibregl.Marker | null = null;
  private pinALabelEl: HTMLSpanElement | null = null;
  private pinBLabelEl: HTMLSpanElement | null = null;

  constructor(
    container: HTMLElement,
    pmtilesUrl: string | undefined,
    callbacks: MapControllerCallbacks,
  ) {
    this.container = container;
    this.callbacks = callbacks;

    registerPmtilesProtocol();

    this.map = new maplibregl.Map({
      container,
      style: resolveBasemapStyle(pmtilesUrl),
      center: LONDON_CENTER,
      zoom: LONDON_ZOOM,
      minZoom: 8.2,
      maxZoom: 15.5,
      attributionControl: false,
    });

    this.tooltipEl = document.createElement("div");
    this.tooltipEl.className = "map-tooltip";
    this.tooltipEl.hidden = true;
    this.container.appendChild(this.tooltipEl);

    this.map.addControl(
      new maplibregl.AttributionControl({ compact: false }),
      "bottom-right",
    );
    this.map.addControl(
      new maplibregl.NavigationControl({ showCompass: false }),
      "top-right",
    );
    this.map.addControl(
      new maplibregl.ScaleControl({ maxWidth: 110, unit: "metric" }),
      "bottom-right",
    );

    // Wait for the style only. "load" also waits for every basemap tile, so one
    // stalled request would hide the hexes. MapLibre loads an inline style on a
    // later frame, so this listener cannot miss the event.
    this.map.once("style.load", () => {
      this.setupHexLayers();
      this.mapReady = true;
      if (this.pendingGeoJson) {
        this.setHexData(this.pendingGeoJson);
        this.pendingGeoJson = null;
      }
      this.applySelectedFilter();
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
      const hit = features[0];
      const h3Index = hit?.properties?.h3Index;
      if (typeof h3Index === "string") {
        this.callbacks.onHexClick(h3Index);
      }
    });
  }

  public setInteractionMode(mode: MapInteractionMode): void {
    this.interactionMode = mode;
    const canvas = this.map.getCanvas();
    if (mode === "drop_a" || mode === "drop_b") {
      canvas.style.cursor = "crosshair";
      this.tooltipEl.hidden = true;
    } else {
      canvas.style.cursor = "";
    }
  }

  public setOverlayMode(mode: MapOverlayMode): void {
    this.overlayMode = mode;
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

  public setHexData(geojson: HexFeatureCollection): void {
    this.tooltipEl.hidden = true;
    if (!this.mapReady) {
      this.pendingGeoJson = geojson;
      return;
    }
    if (this.hoveredHexId !== null) {
      this.hoveredHexId = null;
      this.map.setFilter(HEX_HOVER_LAYER_ID, ["==", ["get", "h3Index"], ""]);
      this.setInteractionMode(this.interactionMode);
    }
    const source = this.map.getSource(HEX_SOURCE_ID) as
      GeoJSONSource | undefined;
    if (source) {
      source.setData(
        geojson as unknown as Parameters<GeoJSONSource["setData"]>[0],
      );
    }
  }

  public setSelectedHex(h3Index: string | null): void {
    this.selectedHexId = h3Index;
    this.applySelectedFilter();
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

  public flyTo(lng: number, lat: number, zoom?: number): void {
    this.map.easeTo({
      center: [lng, lat],
      zoom: zoom ?? Math.max(this.map.getZoom(), 10.6),
      duration: 420,
    });
  }

  public dispose(): void {
    this.pinAMarker?.remove();
    this.pinBMarker?.remove();
    this.tooltipEl.remove();
    this.map.remove();
  }

  private setupHexLayers(): void {
    this.map.addSource(HEX_SOURCE_ID, {
      type: "geojson",
      data: {
        type: "FeatureCollection",
        features: [],
      },
    });

    this.map.addLayer({
      id: HEX_FILL_LAYER_ID,
      type: "fill",
      source: HEX_SOURCE_ID,
      paint: {
        "fill-color": getHexFillColorExpression(this.overlayMode),
        "fill-opacity": getHexFillOpacityExpression(this.overlayMode),
        "fill-outline-color": getHexOutlineColorExpression(),
        "fill-color-transition": { duration: 280, delay: 0 },
        "fill-opacity-transition": { duration: 240, delay: 0 },
      },
    });

    this.map.addLayer({
      id: HEX_HOVER_LAYER_ID,
      type: "line",
      source: HEX_SOURCE_ID,
      filter: ["==", ["get", "h3Index"], ""],
      paint: {
        "line-color": "#1a222b",
        "line-width": 1.8,
      },
    });

    this.map.addLayer({
      id: HEX_SELECTED_LAYER_ID,
      type: "line",
      source: HEX_SOURCE_ID,
      filter: ["==", ["get", "h3Index"], ""],
      paint: {
        "line-color": "#111827",
        "line-width": 2.8,
      },
    });

    this.map.on("mousemove", HEX_FILL_LAYER_ID, (event: MapLayerMouseEvent) => {
      if (this.interactionMode !== "inspect") {
        return;
      }
      const feature = event.features?.[0];
      if (!feature || !feature.properties) {
        return;
      }
      const props = feature.properties;
      const h3Index = String(props.h3Index ?? "");
      if (h3Index !== this.hoveredHexId) {
        this.hoveredHexId = h3Index;
        this.map.setFilter(HEX_HOVER_LAYER_ID, [
          "==",
          ["get", "h3Index"],
          h3Index,
        ]);
      }
      this.map.getCanvas().style.cursor = "pointer";
      this.renderTooltip(event.point.x, event.point.y, props);
    });

    this.map.on("mouseleave", HEX_FILL_LAYER_ID, () => {
      this.hoveredHexId = null;
      this.map.setFilter(HEX_HOVER_LAYER_ID, ["==", ["get", "h3Index"], ""]);
      if (this.interactionMode === "inspect") {
        this.map.getCanvas().style.cursor = "";
      }
      this.tooltipEl.hidden = true;
    });
  }

  private applySelectedFilter(): void {
    if (!this.mapReady) {
      return;
    }
    this.map.setFilter(HEX_SELECTED_LAYER_ID, [
      "==",
      ["get", "h3Index"],
      this.selectedHexId ?? "",
    ]);
  }

  private renderTooltip(
    x: number,
    y: number,
    props: Record<string, unknown>,
  ): void {
    const station = String(props.bestStationName ?? "");
    const activeMins = Number(props.activeMins ?? -1);
    const rent = Number(props.medianRentGbp ?? 0);
    const walkMins = Number(props.walkMins ?? -1);

    const minsText = activeMins >= 0 ? `${activeMins} min` : "Unreachable";
    const rentText = formatHousing(rent, "/mo");
    const priceText = formatHousing(Number(props.medianPriceKGbp), "k");

    const prefix =
      station && walkMins >= 0 ? `${station} (${walkMins}m walk) \u00b7 ` : "";
    this.tooltipEl.textContent = `${prefix}${minsText} \u00b7 Rent ${rentText} \u00b7 Sale ${priceText}`;
    this.tooltipEl.hidden = false;

    const pad = 14;
    const maxX = Math.max(
      pad,
      this.container.clientWidth - this.tooltipEl.offsetWidth - pad,
    );
    const clampedX = Math.min(x + pad, maxX);
    const clampedY = Math.max(pad, y - this.tooltipEl.offsetHeight - 8);
    this.tooltipEl.style.transform = `translate(${clampedX}px, ${clampedY}px)`;
  }
}
