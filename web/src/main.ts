import { latLngToCell } from "h3-js";
import "maplibre-gl/dist/maplibre-gl.css";
import "./styles.css";

import {
  buildHexGeoJson,
  computeReachabilitySummary,
  type MapOverlayMode,
} from "./map/hexLayer";
import {
  CommuteMapController,
  type MapInteractionMode,
} from "./map/mapController";
import { createInitialAppState, type AppState } from "./state/appState";
import { parseUrlState, writeUrlState } from "./state/urlState";
import { ControlPanel } from "./ui/controlPanel";
import { CoverageBadge } from "./ui/coverageBadge";
import { HexInspectorCard } from "./ui/inspectorCard";
import {
  LocationSearch,
  buildLocalPlaces,
  type SearchPlace,
} from "./ui/search";
import {
  hubToPinInput,
  type OfficeHub,
  type PinInput,
  type ReliabilityMode,
  type RentBedroomBand,
  type WeekdayTrip,
} from "./worker/types";
import {
  RouterWorkerClient,
  SupersededRequestError,
} from "./worker/workerClient";

const URL_SYNCED_KEYS: readonly (keyof AppState)[] = [
  "mode",
  "trip",
  "morningArriveMins",
  "eveningDepartMins",
  "satLateDepartMins",
  "maxCutoffMins",
  "maxRentGbp",
  "rentBedrooms",
  "overlayMode",
  "coupleMode",
  "pinA",
  "pinB",
  "selectedHexId",
];

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy execCommand copy when Clipboard API is denied.
    }
  }
  if (
    typeof document === "undefined" ||
    typeof document.execCommand !== "function"
  ) {
    return false;
  }
  const previousFocus =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    previousFocus?.focus();
  }
}

function bootstrap(): void {
  const mapEl = document.getElementById("map");
  const panelEl = document.getElementById("control-panel");
  const inspectorEl = document.getElementById("inspector-card");

  if (!mapEl || !panelEl || !inspectorEl) {
    throw new Error("Required application mount nodes are missing.");
  }

  let state: AppState = parseUrlState(
    window.location.search,
    createInitialAppState(),
  );
  let routingReady = false;
  let revision = 0;
  const workerClient = new RouterWorkerClient();

  const mapController = new CommuteMapController(
    mapEl,
    import.meta.env.VITE_PMTILES_URL,
    {
      onHexClick: (h3Index) => {
        void selectHex(h3Index);
      },
      onPinDropped: (slot, lng, lat) => {
        const label = `Pinned location (${lat.toFixed(3)}, ${lng.toFixed(3)})`;
        if (slot === "A") {
          setState({
            pinA: { lng, lat, label },
            interactionMode: "inspect",
          });
        } else {
          setState({
            pinB: { lng, lat, label },
            coupleMode: true,
            interactionMode: "inspect",
          });
        }
        mapController.setInteractionMode("inspect");
        void recomputeIsochrone();
      },
    },
  );

  const controlPanel = new ControlPanel(panelEl, {
    onModeChange: (mode: ReliabilityMode) => {
      if (mode === state.mode) {
        return;
      }
      setState({ mode });
      void recomputeIsochrone();
    },
    onTripChange: (trip: WeekdayTrip) => {
      if (trip === state.trip) {
        return;
      }
      setState({ trip });
      void recomputeIsochrone();
    },
    onMorningArriveChange: (morningArriveMins: number) => {
      if (morningArriveMins === state.morningArriveMins) {
        return;
      }
      setState({ morningArriveMins });
      void recomputeIsochrone();
    },
    onEveningDepartChange: (eveningDepartMins: number) => {
      if (eveningDepartMins === state.eveningDepartMins) {
        return;
      }
      setState({ eveningDepartMins });
      void recomputeIsochrone();
    },
    onSatLateDepartChange: (satLateDepartMins: number) => {
      if (satLateDepartMins === state.satLateDepartMins) {
        return;
      }
      setState({ satLateDepartMins });
      void recomputeIsochrone();
    },
    onCutoffChange: (maxCutoffMins: number) => {
      setState({ maxCutoffMins });
      refreshVisualLayers();
    },
    onMaxRentChange: (maxRentGbp: number) => {
      setState({ maxRentGbp });
      refreshVisualLayers();
    },
    onRentBedroomsChange: (rentBedrooms: RentBedroomBand) => {
      if (rentBedrooms === state.rentBedrooms) {
        return;
      }
      setState({ rentBedrooms });
      refreshVisualLayers();
      refreshOpenInspector();
    },
    onOverlayModeChange: (overlayMode: MapOverlayMode) => {
      setState({ overlayMode });
      mapController.setOverlayMode(overlayMode);
      refreshControlPanel();
    },
    onSelectHubA: (hub: OfficeHub) => {
      setState({
        pinA: hubToPinInput(hub),
        interactionMode: "inspect",
      });
      mapController.setInteractionMode("inspect");
      mapController.flyTo(hub.lng, hub.lat);
      void recomputeIsochrone();
    },
    onSelectHubB: (hub: OfficeHub) => {
      setState({
        pinB: hubToPinInput(hub),
        interactionMode: "inspect",
      });
      mapController.setInteractionMode("inspect");
      mapController.flyTo(hub.lng, hub.lat);
      void recomputeIsochrone();
    },
    onToggleCoupleMode: (coupleMode: boolean) => {
      setState({
        coupleMode,
        interactionMode: "inspect",
      });
      mapController.setInteractionMode("inspect");
      void recomputeIsochrone();
    },
    onToggleDropPin: (targetMode: MapInteractionMode) => {
      const nextMode: MapInteractionMode =
        state.interactionMode === targetMode ? "inspect" : targetMode;
      setState({
        interactionMode: nextMode,
        mobileSheetExpanded:
          nextMode === "inspect" ? state.mobileSheetExpanded : false,
      });
      mapController.setInteractionMode(nextMode);
      refreshControlPanel();
    },
    onToggleMobileSheet: () => {
      setState({ mobileSheetExpanded: !state.mobileSheetExpanded });
      refreshControlPanel();
    },
    onShareLink: async () => {
      writeUrlState(state);
      return copyTextToClipboard(window.location.href);
    },
    onReset: () => {
      const defaults = createInitialAppState();
      setState({
        mode: defaults.mode,
        trip: defaults.trip,
        morningArriveMins: defaults.morningArriveMins,
        eveningDepartMins: defaults.eveningDepartMins,
        satLateDepartMins: defaults.satLateDepartMins,
        maxCutoffMins: defaults.maxCutoffMins,
        maxRentGbp: defaults.maxRentGbp,
        rentBedrooms: defaults.rentBedrooms,
        overlayMode: defaults.overlayMode,
        coupleMode: defaults.coupleMode,
        pinA: defaults.pinA,
        pinB: defaults.pinB,
        interactionMode: defaults.interactionMode,
        selectedHexId: defaults.selectedHexId,
        explanation: null,
      });
      locationSearch.clear();
      mapController.setInteractionMode(defaults.interactionMode);
      mapController.setOverlayMode(defaults.overlayMode);
      mapController.setSelectedHex(null);
      mapController.setRouteOverlay(null);
      inspectorCard.hide();
      if (!routingReady) {
        refreshVisualLayers();
        return;
      }
      void recomputeIsochrone();
    },
  });

  const inspectorCard = new HexInspectorCard(inspectorEl, () => {
    setState({ selectedHexId: null, explanation: null });
    mapController.setSelectedHex(null);
    mapController.setRouteOverlay(null);
    inspectorCard.hide();
    refreshControlPanel();
  });

  const bannerHost = mapEl.parentElement ?? document.body;
  const mapPickBanner = document.createElement("div");
  mapPickBanner.className = "map-pick-banner";
  mapPickBanner.setAttribute("role", "status");
  mapPickBanner.setAttribute("aria-live", "polite");
  mapPickBanner.hidden = true;
  const mapPickText = document.createElement("span");
  mapPickText.className = "map-pick-banner__text";
  const mapPickCancelBtn = document.createElement("button");
  mapPickCancelBtn.type = "button";
  mapPickCancelBtn.className = "map-pick-banner__cancel";
  mapPickCancelBtn.textContent = "Cancel";
  mapPickCancelBtn.addEventListener("click", () => cancelMapPick());
  mapPickBanner.append(mapPickText, mapPickCancelBtn);
  bannerHost.appendChild(mapPickBanner);

  const coverageBadge = new CoverageBadge(bannerHost);
  window.addEventListener("pagehide", () => coverageBadge.dispose(), {
    once: true,
  });

  const locationSearch = new LocationSearch(controlPanel.searchContainer, {
    onInspectPlace: (place: SearchPlace) => {
      setState({ interactionMode: "inspect", mobileSheetExpanded: false });
      mapController.setInteractionMode("inspect");
      mapController.flyTo(place.lng, place.lat, 12);
      if (state.loading) {
        locationSearch.setFeedback(
          "Still updating commute times. Try again in a moment.",
        );
        refreshControlPanel();
        return;
      }
      const h3Index = latLngToCell(place.lat, place.lng, 9);
      const hasCell = state.cells.some((cell) => cell.h3Index === h3Index);
      if (!hasCell) {
        locationSearch.setFeedback(
          `No mapped station within a 20-minute walk of ${place.label}.`,
        );
        refreshControlPanel();
        return;
      }
      locationSearch.setFeedback(null);
      void selectHex(h3Index);
    },
    onSetWorkplace: (slot: "A" | "B", place: SearchPlace) => {
      const pin: PinInput = {
        lng: place.lng,
        lat: place.lat,
        label: place.label,
        ...(place.hubId ? { hubId: place.hubId } : {}),
      };
      if (slot === "A") {
        setState({
          pinA: pin,
          interactionMode: "inspect",
          mobileSheetExpanded: false,
        });
      } else {
        setState({
          pinB: pin,
          coupleMode: true,
          interactionMode: "inspect",
          mobileSheetExpanded: false,
        });
      }
      mapController.setInteractionMode("inspect");
      mapController.flyTo(place.lng, place.lat, 12);
      void recomputeIsochrone();
    },
  });

  function cancelMapPick(): void {
    if (state.interactionMode === "inspect") return;
    setState({ interactionMode: "inspect" });
    mapController.setInteractionMode("inspect");
    refreshControlPanel();
  }

  function refreshMapPickBanner(): void {
    const active = state.interactionMode !== "inspect";
    mapPickBanner.hidden = !active;
    if (!active) return;

    mapPickBanner.classList.toggle(
      "map-pick-banner--b",
      state.interactionMode === "drop_b",
    );
    const target = !state.coupleMode
      ? "your workplace"
      : state.interactionMode === "drop_b"
        ? "Workplace B"
        : "Workplace A";
    mapPickText.textContent = `Click anywhere on the map to set ${target} \u00b7 Esc to cancel`;
  }

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (coverageBadge.closePopover()) {
        return;
      }
      if (state.interactionMode !== "inspect") {
        cancelMapPick();
        return;
      }
      if (state.selectedHexId !== null) {
        setState({ selectedHexId: null, explanation: null });
        mapController.setSelectedHex(null);
        mapController.setRouteOverlay(null);
        inspectorCard.hide();
        refreshControlPanel();
      }
    }
  });

  function setState(patch: Partial<AppState>): void {
    state = { ...state, ...patch };
    if (URL_SYNCED_KEYS.some((key) => key in patch)) {
      writeUrlState(state);
    }
  }

  function refreshCoverageBadge(): void {
    const suppressed =
      state.interactionMode !== "inspect" ||
      state.selectedHexId !== null ||
      (inspectorEl !== null && !inspectorEl.hidden);
    coverageBadge.update(state.engineSource, state.snapshotModes, suppressed);
  }

  function refreshControlPanel(): void {
    const summary = computeReachabilitySummary(
      state.cells,
      state.mode,
      state.maxCutoffMins,
      state.maxRentGbp,
      state.rentBedrooms,
    );
    controlPanel.update(state, summary);
    refreshCoverageBadge();
    locationSearch.updateContext({ coupleMode: state.coupleMode });
    refreshMapPickBanner();
  }

  function refreshVisualLayers(): void {
    const geojson = buildHexGeoJson(state.cells, {
      mode: state.mode,
      maxCutoffMins: state.maxCutoffMins,
      maxRentGbp: state.maxRentGbp,
      rentBedrooms: state.rentBedrooms,
    });
    mapController.setHexData(geojson);
    refreshControlPanel();
  }

  function refreshOpenInspector(): void {
    if (!state.explanation || !state.resolvedPinA) {
      return;
    }
    inspectorCard.render(
      state.explanation,
      state.mode,
      state.trip,
      state.resolvedPinA,
      state.resolvedPinB,
      state.engineSource,
      {
        morningArriveMins: state.morningArriveMins,
        eveningDepartMins: state.eveningDepartMins,
        satLateDepartMins: state.satLateDepartMins,
      },
      state.rentBedrooms,
    );
  }

  async function recomputeIsochrone(): Promise<void> {
    if (!routingReady) {
      refreshControlPanel();
      return;
    }
    const current = ++revision;
    setState({
      loading: true,
      routingError: undefined,
      cells: [],
      computeMs: 0,
      resolvedPinA: null,
      resolvedPinB: null,
      explanation: null,
    });
    mapController.setSelectedHex(null);
    mapController.setRouteOverlay(null);
    inspectorCard.hide();
    refreshVisualLayers();
    mapController.setPins(state.pinA, state.coupleMode ? state.pinB : null);

    try {
      const result = await workerClient.computeIsochrone({
        mode: state.mode,
        trip: state.trip,
        pinA: state.pinA,
        pinB: state.coupleMode ? state.pinB : null,
        maxCutoffMins: state.maxCutoffMins,
        morningArriveMins: state.morningArriveMins,
        eveningDepartMins: state.eveningDepartMins,
        satLateDepartMins: state.satLateDepartMins,
      });

      if (current !== revision) return;
      setState({
        cells: result.cells,
        computeMs: result.computeMs,
        engineSource: result.engineSource,
        resolvedPinA: result.pinA,
        resolvedPinB: result.pinB,
        snapshotNotice: result.snapshotNotice ?? state.snapshotNotice,
        snapshotModes: result.snapshotModes ?? state.snapshotModes,
        loading: false,
      });
      locationSearch.updateContext({
        coupleMode: state.coupleMode,
        localPlaces: buildLocalPlaces(result.cells),
      });

      refreshVisualLayers();

      if (state.selectedHexId) {
        if (state.cells.some((cell) => cell.h3Index === state.selectedHexId)) {
          void selectHex(state.selectedHexId);
        } else {
          setState({ selectedHexId: null });
          refreshControlPanel();
        }
      }
    } catch (error) {
      if (current !== revision || error instanceof SupersededRequestError)
        return;
      setState({
        loading: false,
        selectedHexId: null,
        routingError:
          error instanceof Error ? error.message : "Routing failed.",
      });
      refreshControlPanel();
    }
  }

  async function selectHex(h3Index: string): Promise<void> {
    if (state.loading || !state.cells.some((cell) => cell.h3Index === h3Index))
      return;
    const current = revision;
    const {
      mode,
      trip,
      morningArriveMins,
      eveningDepartMins,
      satLateDepartMins,
      pinA,
      pinB,
      coupleMode,
      resolvedPinA,
      resolvedPinB,
    } = state;
    if (!resolvedPinA) return;
    setState({
      selectedHexId: h3Index,
      explanation: null,
      routingError: undefined,
    });
    inspectorCard.hide();
    mapController.setSelectedHex(h3Index);
    mapController.setRouteOverlay(null);
    refreshControlPanel();

    try {
      const explanation = await workerClient.explainHex({
        h3Index,
        mode,
        trip,
        pinA,
        pinB: coupleMode ? pinB : null,
        morningArriveMins,
        eveningDepartMins,
        satLateDepartMins,
      });
      if (current !== revision || state.selectedHexId !== h3Index) return;
      setState({ explanation });
      mapController.setRouteOverlay(explanation);
      inspectorCard.render(
        explanation,
        mode,
        trip,
        resolvedPinA,
        resolvedPinB,
        state.engineSource,
        {
          morningArriveMins,
          eveningDepartMins,
          satLateDepartMins,
        },
        state.rentBedrooms,
      );
      refreshCoverageBadge();
    } catch (error) {
      if (
        current !== revision ||
        state.selectedHexId !== h3Index ||
        error instanceof SupersededRequestError
      )
        return;
      setState({
        selectedHexId: null,
        routingError:
          error instanceof Error ? error.message : "Route details unavailable.",
      });
      mapController.setSelectedHex(null);
      mapController.setRouteOverlay(null);
      refreshControlPanel();
    }
  }

  async function start(): Promise<void> {
    mapController.setOverlayMode(state.overlayMode);
    refreshControlPanel();
    try {
      const ack = await workerClient.init({
        snapshotBaseUrl: import.meta.env.VITE_SNAPSHOT_BASE_URL,
        wasmUrl: import.meta.env.VITE_WASM_URL,
      });
      routingReady = true;
      setState({
        engineSource: ack.engineSource,
        snapshotNotice: ack.notice,
      });
      await recomputeIsochrone();
    } catch (error) {
      const detail =
        error instanceof Error
          ? error.message
          : "Failed to initialise routing worker.";
      setState({
        loading: false,
        routingError: `Routing engine unavailable: ${detail}`,
      });
      refreshControlPanel();
    }
  }

  void start();
}

bootstrap();
