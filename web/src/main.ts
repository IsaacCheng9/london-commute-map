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
import { ControlPanel } from "./ui/controlPanel";
import { HexInspectorCard } from "./ui/inspectorCard";
import {
  hubToPinInput,
  type OfficeHub,
  type ReliabilityMode,
} from "./worker/types";
import {
  RouterWorkerClient,
  SupersededRequestError,
} from "./worker/workerClient";

function bootstrap(): void {
  const mapEl = document.getElementById("map");
  const panelEl = document.getElementById("control-panel");
  const inspectorEl = document.getElementById("inspector-card");

  if (!mapEl || !panelEl || !inspectorEl) {
    throw new Error("Required application mount nodes are missing.");
  }

  let state: AppState = createInitialAppState();
  const workerClient = new RouterWorkerClient();

  const mapController = new CommuteMapController(
    mapEl,
    import.meta.env.VITE_PMTILES_URL,
    {
      onHexClick: (h3Index) => {
        void selectHex(h3Index);
      },
      onPinDropped: (slot, lng, lat) => {
        const label = `Custom Pin ${slot} (${lat.toFixed(3)}, ${lng.toFixed(3)})`;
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
      refreshVisualLayers();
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
  });

  const inspectorCard = new HexInspectorCard(inspectorEl, () => {
    setState({ selectedHexId: null, explanation: null });
    mapController.setSelectedHex(null);
    inspectorCard.hide();
  });

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (state.interactionMode !== "inspect") {
        setState({ interactionMode: "inspect" });
        mapController.setInteractionMode("inspect");
        refreshControlPanel();
        return;
      }
      if (state.selectedHexId !== null) {
        setState({ selectedHexId: null, explanation: null });
        mapController.setSelectedHex(null);
        inspectorCard.hide();
      }
    }
  });

  function setState(patch: Partial<AppState>): void {
    state = { ...state, ...patch };
  }

  function refreshControlPanel(): void {
    const summary = computeReachabilitySummary(
      state.cells,
      state.mode,
      state.maxCutoffMins,
      state.maxRentGbp,
    );
    controlPanel.update(state, summary);
  }

  function refreshVisualLayers(): void {
    const geojson = buildHexGeoJson(state.cells, {
      mode: state.mode,
      maxCutoffMins: state.maxCutoffMins,
      maxRentGbp: state.maxRentGbp,
    });
    mapController.setHexData(geojson);
    refreshControlPanel();
  }

  async function recomputeIsochrone(): Promise<void> {
    setState({ loading: true });
    refreshControlPanel();
    mapController.setPins(state.pinA, state.coupleMode ? state.pinB : null);

    try {
      const result = await workerClient.computeIsochrone({
        mode: state.mode,
        pinA: state.pinA,
        pinB: state.coupleMode ? state.pinB : null,
        maxCutoffMins: state.maxCutoffMins,
      });

      setState({
        cells: result.cells,
        computeMs: result.computeMs,
        engineSource: result.engineSource,
        resolvedPinA: result.pinA,
        resolvedPinB: result.pinB,
        snapshotNotice: result.snapshotNotice ?? state.snapshotNotice,
        loading: false,
      });

      refreshVisualLayers();

      if (state.selectedHexId) {
        void selectHex(state.selectedHexId);
      }
    } catch (error) {
      if (error instanceof SupersededRequestError) {
        return;
      }
      setState({ loading: false });
      refreshControlPanel();
    }
  }

  async function selectHex(h3Index: string): Promise<void> {
    setState({ selectedHexId: h3Index });
    mapController.setSelectedHex(h3Index);

    const requestSnapshot = {
      mode: state.mode,
      pinA: state.pinA,
      pinB: state.pinB,
      coupleMode: state.coupleMode,
    };

    try {
      const explanation = await workerClient.explainHex({
        h3Index,
        mode: requestSnapshot.mode,
        pinA: requestSnapshot.pinA,
        pinB: requestSnapshot.coupleMode ? requestSnapshot.pinB : null,
      });
      if (
        state.selectedHexId !== h3Index ||
        state.mode !== requestSnapshot.mode ||
        state.pinA !== requestSnapshot.pinA ||
        state.pinB !== requestSnapshot.pinB ||
        state.coupleMode !== requestSnapshot.coupleMode
      ) {
        return;
      }
      setState({ explanation });
      inspectorCard.render(
        explanation,
        requestSnapshot.mode,
        requestSnapshot.pinA.label,
        requestSnapshot.coupleMode ? requestSnapshot.pinB.label : null,
      );
    } catch (error) {
      if (error instanceof SupersededRequestError) {
        return;
      }
      if (state.selectedHexId === h3Index) {
        inspectorCard.hide();
      }
    }
  }

  async function start(): Promise<void> {
    refreshControlPanel();
    try {
      const ack = await workerClient.init({
        snapshotBaseUrl: import.meta.env.VITE_SNAPSHOT_BASE_URL,
        wasmUrl: import.meta.env.VITE_WASM_URL,
      });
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
        snapshotNotice: `Routing engine unavailable: ${detail}`,
      });
      refreshControlPanel();
    }
  }

  void start();
}

bootstrap();
