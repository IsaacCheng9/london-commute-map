import type { PlaceRow } from "./areaPlaces";
import areaPlacesUrl from "./areaPlaces.json?url";
import { LondonDemoEngine } from "./demoEngine";
import { packIsochrone } from "./isochroneReply";
import { loadLastTrains, type LastTrainFinder } from "./lastTrains";
import { loadNearestPlaces, type PlaceLookup } from "./nearestPlaces";
import {
  type AccessTable,
  formatSnapshotManifestNotice,
  loadRemoteBusSnapshots,
  loadRemoteDrives,
  loadRemoteSnapshots,
  type RemoteBusSnapshotBundle,
  type RemoteSnapshotBundle,
  type SnapshotManifest,
} from "./snapshotClient";
import { getAreaTravel } from "../ui/monthlyCost";
import {
  getOfficeHub,
  hasWay,
  hubToPinInput,
  isHomebound,
  resolveCommuteTimes,
  type AreaRoutes,
  type AreaRoutesRequest,
  type EngineSource,
  type LoadFailure,
  type ResolvedAccessMode,
  type SnapshotExtras,
  type TransitNetworkOverlay,
  type WalkSpeed,
  type WorkerInitConfig,
  type WorkerRequest,
  type WorkerResponse,
} from "./types";

import {
  BUS_WASM_NUM_DRAWS,
  dropRouterFiles,
  WasmEngine,
  type WasmRouterBindings,
} from "./wasmEngine";

export interface RouterWorkerDeps {
  readonly postMessage: (message: WorkerResponse) => void;
  readonly demoEngine?: Pick<
    LondonDemoEngine,
    "computeIsochrone" | "explainHex" | "quickCheckTrips"
  > &
    Partial<
      Pick<
        LondonDemoEngine,
        "getTransitNetwork" | "getAreaFigures" | "areaRoutes"
      >
    >;
  readonly loadSnapshots?: (baseUrl: string) => Promise<RemoteSnapshotBundle>;
  readonly loadBusSnapshots?: (
    baseUrl: string,
    manifest?: SnapshotManifest,
  ) => Promise<RemoteBusSnapshotBundle>;
  readonly importWasm?: (url: string) => Promise<WasmRouterBindings>;
  readonly loadPlaces?: typeof loadNearestPlaces;
  readonly loadDrives?: typeof loadRemoteDrives;
  readonly loadAreaPlaces?: typeof loadAreaPlaces;
}

const AREA_PLACES_TIMEOUT_MS = 3000;

interface WasmInitResult {
  readonly source: EngineSource;
  readonly railEngine: WasmEngine | null;
  readonly baseUrl?: string;
  readonly bindings?: WasmRouterBindings;
  readonly snapshots?: RemoteSnapshotBundle;
  readonly hasBuses: boolean;
  readonly transitNetwork?: TransitNetworkOverlay;
  readonly notice?: string;
  readonly failure?: LoadFailure;
  readonly modes?: readonly string[];
}

/** Share one load between requests, but try again after a failure. */
function loadOnce<T>(load: () => Promise<T>): () => Promise<T> {
  let loading: Promise<T> | undefined;
  return () =>
    (loading ??= load().catch((error: unknown) => {
      loading = undefined;
      throw error;
    }));
}

/** Load the list of places, or an empty one, as the map works without it. */
async function loadAreaPlaces(): Promise<readonly PlaceRow[]> {
  try {
    // Everything that follows the first map waits for this.
    const signal = AbortSignal.timeout(AREA_PLACES_TIMEOUT_MS);
    return await (await fetch(areaPlacesUrl, { signal })).json();
  } catch {
    return [];
  }
}

/**
 * Create an isolated, unit-testable worker message handler with injectable
 * snapshot loader and WASM importer dependencies.
 */
export function createRouterWorkerHandler(
  deps: RouterWorkerDeps,
): (message: WorkerRequest) => Promise<void> {
  const demoEngine = deps.demoEngine ?? new LondonDemoEngine();
  const loadSnapshots =
    deps.loadSnapshots ??
    ((baseUrl: string) =>
      loadRemoteSnapshots(baseUrl).catch(() =>
        // The browser may hold a manifest older than the files, so try once
        // more without its cache.
        loadRemoteSnapshots(baseUrl, (url, init) =>
          fetch(url, { ...init, cache: "reload" }),
        ),
      ));
  const loadBusSnapshots =
    deps.loadBusSnapshots ??
    ((baseUrl: string, manifest?: SnapshotManifest) =>
      loadRemoteBusSnapshots(baseUrl, fetch, manifest));
  const importWasm =
    deps.importWasm ??
    ((url: string) =>
      import(/* @vite-ignore */ url) as Promise<WasmRouterBindings>);

  let railEngine: WasmEngine | null = null;
  let busEngine: WasmEngine | null = null;
  let initGeneration = 0;
  let walkSpeed: WalkSpeed = "normal";
  let extras: Promise<void> | undefined;
  let engineError: unknown;
  let latestIsochrone = 0;
  let activeSource: EngineSource = "demo";
  let areaRoutes:
    | { readonly engine: unknown; readonly key: string; readonly routes: AreaRoutes }
    | undefined;
  let latestQuickTrips = 0;
  let ridesTimed = 0;
  let latestByTime = 0;
  let latestTravel = 0;
  let latestBackups = 0;
  /** Requests under way, apart from any for backups. */
  let othersActive = 0;
  /**
   * Track an in-flight INIT until its engine and loaders are ready.
   * Ordering invariant: the port delivers messages in FIFO order, and INIT
   * publishes initBusy before its first await, so a COMPUTE_ISOCHRONE
   * pipelined behind INIT always awaits this promise and runs on the engine
   * INIT builds rather than a stale or demo one.
   */
  let initBusy: Promise<void> | undefined;
  /** Record whether the latest settled INIT fell back due to a load failure. */
  let initFailed = false;
  let snapshotNotice: string | undefined;
  let snapshotModes: readonly string[] | undefined;
  let drives: AccessTable | undefined;
  let getDrives: () => Promise<void>;
  let getPlaces: () => Promise<PlaceLookup | undefined> = async () => undefined;
  let getLate: () => Promise<LastTrainFinder | undefined> = async () => undefined;

  function selectEngine({
    includeBuses,
    accessMode,
  }: Partial<AreaRoutesRequest>) {
    let engine: WasmEngine | null;
    // Change an engine's walking speed only once it is needed.
    if (includeBuses !== false && busEngine !== null) {
      engine = busEngine = busEngine.atWalkSpeed(walkSpeed);
    } else {
      engine = railEngine &&= railEngine.atWalkSpeed(walkSpeed);
    }
    // Take up no time or memory for people who never drive.
    if (drives && accessMode && hasWay(accessMode, "drive")) {
      engine?.addDrives(drives, railEngine!);
    }
    return engine ?? demoEngine;
  }

  async function loadWasm(url: string): Promise<WasmRouterBindings> {
    const bindings = await importWasm(url);
    if (!bindings.WasmRouter?.from_snapshots) {
      throw new Error("Loaded module lacks WasmRouter.from_snapshots.");
    }
    // wasm-bindgen looks beside its script but drops the version after the "?".
    const engine = url.replace(/[^/]*\?/, "router_wasm_bg.wasm?");
    await bindings.default(engine === url ? undefined : { module_or_path: engine });
    return bindings;
  }

  async function tryInitWasmEngine(
    config: WorkerInitConfig,
  ): Promise<WasmInitResult> {
    const baseUrl = config.snapshotBaseUrl?.trim();
    if (!baseUrl) {
      return {
        source: "demo",
        railEngine: null,
        hasBuses: false,
        notice:
          "Built-in Greater London demo network active. Set VITE_SNAPSHOT_BASE_URL to connect R2 binary snapshots and router-wasm.",
      };
    }

    try {
      if (engineError) throw engineError;
      const wasmJsUrl =
        config.wasmUrl?.trim() ||
        `${baseUrl.replace(/\/+$/, "")}/router_wasm.js`;
      // Load the engine beside the data, as neither needs the other.
      const [snapshots, bindings] = await Promise.all([
        loadSnapshots(baseUrl),
        loadWasm(wasmJsUrl),
      ]);
      const nextRailEngine = new WasmEngine(bindings, snapshots);

      const modes =
        snapshots.manifest && snapshots.manifest.modes.length > 0
          ? [...snapshots.manifest.modes]
          : undefined;
      const hasBuses = Boolean(snapshots.manifest?.hasBuses);
      const transitNetwork = nextRailEngine.extractTransitNetwork(
        snapshots.timetableBytes,
      );

      return {
        source: "wasm",
        railEngine: nextRailEngine,
        baseUrl,
        bindings,
        snapshots,
        hasBuses,
        transitNetwork,
        notice: snapshots.manifest
          ? formatSnapshotManifestNotice(snapshots.manifest)
          : `Connected to router-wasm (${snapshots.walks.header.numHexes} H3 hexes, ${snapshots.walks.header.numStations} stations, ${snapshots.walks.header.numEdges} walk edges, ${snapshots.rents.header.numHexes} rent cells).`,
        ...(modes ? { modes } : {}),
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      // Browsers from before SIMD can't compile the engine. Check the name, as
      // some have WebAssembly turned off, and updating them wouldn't help.
      const isOldBrowser =
        error instanceof Error && error.name === "CompileError";
      return {
        source: "demo",
        railEngine: null,
        hasBuses: false,
        failure: isOldBrowser ? "browser" : "data",
        notice: `Remote WASM snapshots unavailable (${detail}); running built-in London demo engine.`,
      };
    }
  }

  async function loadBusesInBackground(
    generation: number,
    baseUrl: string,
    bindings: WasmRouterBindings,
    snapshots: RemoteSnapshotBundle,
    sourceRailEngine: WasmEngine,
  ): Promise<void> {
    try {
      const bus = await loadBusSnapshots(baseUrl, snapshots.manifest);
      if (generation !== initGeneration) {
        return;
      }
      const hasVerifiableCycles =
        Boolean(snapshots.cyclesBytes && snapshots.cycles) &&
        sourceRailEngine.hasCycles;
      const expectedCycleStopNames = hasVerifiableCycles
        ? Array.from(
            { length: snapshots.cycles!.header.numStations },
            (_, stop) => sourceRailEngine.stopName(stop),
          )
        : undefined;
      const nextBusEngine = new WasmEngine(
        bindings,
        {
          ...snapshots,
          timetableBytes: bus.timetableBytes,
          walksBytes: bus.walksBytes,
          timetable: bus.timetable,
          walks: bus.walks,
          ...(hasVerifiableCycles
            ? {}
            : { cyclesBytes: undefined, cycles: undefined }),
        },
        {
          numDraws: BUS_WASM_NUM_DRAWS,
          ...(expectedCycleStopNames ? { expectedCycleStopNames } : {}),
        },
      );
      busEngine = nextBusEngine;
      deps.postMessage({
        type: "BUSES_READY",
        available: true,
      });
    } catch {
      if (generation !== initGeneration) {
        return;
      }
      busEngine = null;
      deps.postMessage({
        type: "BUSES_READY",
        available: false,
      });
    }
  }

  function usesWay(message: WorkerRequest, way: ResolvedAccessMode): boolean {
    const request =
      message.type === "COMPUTE_ISOCHRONE"
        ? message.payload
        : "request" in message
          ? message.request
          : message;
    const mode = "accessMode" in request ? request.accessMode : undefined;
    return mode !== undefined && hasWay(mode, way);
  }

  /** Return whether an answer without the late files could be wrong. */
  function needsExtras(message: WorkerRequest): boolean {
    if (message.type === "COMPUTE_ISOCHRONE") {
      return usesWay(message, "cycle");
    }
    return message.type !== "INIT";
  }

  return async (message: WorkerRequest): Promise<void> => {
    if (message.type === "SET_WALK_SPEED") {
      walkSpeed = message.walkSpeed;
      // These belong to an engine that nothing uses at the new speed.
      areaRoutes = undefined;
      return;
    }
    if (message.type === "DROP_BACKUPS") {
      latestBackups = 0;
      return;
    }
    if (message.type === "BACKUPS") latestBackups = message.requestId;
    else othersActive += 1;
    // Release initBusy in finally if INIT exits early or throws.
    let releaseInit: (() => void) | undefined;
    try {
      const { requestId: isochroneId = 0, isTrial = false } =
        message.type === "COMPUTE_ISOCHRONE" ? message.payload : {};
      latestIsochrone = isochroneId || latestIsochrone;
      if (isochroneId && !isTrial) latestByTime = latestBackups = 0;
      // The page pipelines the first isochrone right after INIT so the worker
      // does not idle while INIT_READY crosses back to the main thread.
      // Ordering invariant: port FIFO delivery plus synchronous initBusy
      // publication in INIT ensures this request always waits for INIT's
      // engine before computing.
      if (message.type === "COMPUTE_ISOCHRONE") {
        const waitedForInit = initBusy !== undefined;
        // Loop while any INIT is still in flight so a re-init also settles first.
        while (initBusy !== undefined) await initBusy;
        // Drop a request pipelined behind a failing INIT; the page shows a
        // failure card and sends a fresh request only if the user picks demo.
        if (waitedForInit && initFailed) return;
        // Skip a map superseded while waiting for INIT.
        if (isochroneId && isochroneId !== latestIsochrone) return;
      }
      const awaitsExtras = extras && needsExtras(message);
      const awaitsDrives =
        railEngine && !drives && usesWay(message, "drive");
      if (awaitsExtras || awaitsDrives) {
        if (awaitsExtras) await extras;
        if (awaitsDrives && !engineError) await getDrives();
        // The page starts again after this, and asks for everything it needs.
        if (engineError) return;
        // Skip a map the page replaced while this one waited.
        if (isochroneId && isochroneId !== latestIsochrone) return;
      }
      switch (message.type) {
        case "INIT": {
          const generation = ++initGeneration;
          busEngine = null;
          extras = undefined;
          // Publish initBusy before the first await so any pipelined request
          // delivered later on the port waits for this engine.
          let settle!: () => void;
          const busy = new Promise<void>((resolve) => (settle = resolve));
          initBusy = busy;
          initFailed = false;
          releaseInit = () => {
            if (initBusy === busy) initBusy = undefined;
            settle();
          };
          const initResult = await tryInitWasmEngine(message.config);
          if (generation !== initGeneration) {
            releaseInit();
            return;
          }
          railEngine = initResult.railEngine;
          activeSource = initResult.source;
          initFailed = Boolean(initResult.failure);
          snapshotNotice = initResult.notice;
          snapshotModes = initResult.modes;
          const { baseUrl, bindings } = initResult;
          const complete = initResult.snapshots?.complete;
          // The requests that follow keep these, so leave out the large files.
          let snapshots =
            initResult.snapshots && dropRouterFiles(initResult.snapshots);
          drives = undefined;
          // Keep these files off the first load, as not everyone needs them.
          getDrives = loadOnce(async () => {
            const load = deps.loadDrives ?? loadRemoteDrives;
            const loaded = await load(baseUrl!, snapshots?.manifest);
            // Check that it fits, so that trying again gets another copy.
            railEngine?.addDrives(loaded, railEngine);
            drives = loaded;
          });
          getPlaces = loadOnce(async () => {
            if (!baseUrl || !snapshots) return undefined;
            const load = deps.loadPlaces ?? loadNearestPlaces;
            const lookup = await load(baseUrl, snapshots);
            // Only the check on that download needs the raw file.
            snapshots = { ...snapshots, neighbourhoodBytes: undefined };
            return lookup;
          });
          getLate = loadOnce(async () => {
            const manifest = snapshots?.manifest;
            return baseUrl && bindings && manifest
              ? loadLastTrains(baseUrl, manifest, bindings)
              : undefined;
          });
          // Release pipelined requests now that engine state is published.
          // When complete is set, INIT_READY and extras are set synchronously
          // below before the first await, so INIT_READY is still posted first.
          releaseInit();
          // Start this only now, so that it doesn't slow the first map.
          const loadingPlaces = railEngine
            ? (deps.loadAreaPlaces ?? loadAreaPlaces)()
            : [];
          let listedPlaces = complete ? [] : await loadingPlaces;
          if (generation !== initGeneration) return;
          const transitNetwork =
            railEngine !== null
              ? initResult.transitNetwork
              : demoEngine.getTransitNetwork?.();
          const getExtras = (): SnapshotExtras => {
            const areaFigures = (railEngine ?? demoEngine).getAreaFigures?.();
            return {
              hasCycles: railEngine ? railEngine.hasCycles : true,
              hasCrime: railEngine ? railEngine.hasCrime : true,
              ...(railEngine &&
              snapshots?.manifest?.placesSha256 &&
              snapshots.neighbourhood
                ? { hasPlaces: true }
                : {}),
              // Engines from before the last trains home can't read the file.
              ...(snapshots?.manifest?.hasLateTrains && bindings?.LateTrains
                ? { hasLateTrains: true }
                : {}),
              ...(areaFigures ? { areaFigures } : {}),
              ...(railEngine
                ? {
                    nearStations: railEngine.getNearStations(),
                    areaPlaces: railEngine.getAreaPlaces(listedPlaces),
                  }
                : {}),
            };
          };
          deps.postMessage({
            type: "INIT_READY",
            requestId: message.requestId,
            engineSource: activeSource,
            ...(initResult.failure ? { failure: initResult.failure } : {}),
            // Don't swap real drives for made-up ones if the real data fails.
            hasDrives: railEngine
              ? snapshots?.manifest?.hasDrives === true
              : !message.config.snapshotBaseUrl?.trim(),
            hasBuses: initResult.hasBuses,
            ...(railEngine?.hasHighSpeed ? { hasHighSpeed: true } : {}),
            ...(complete ? { extrasLoading: true } : getExtras()),
            ...(transitNetwork ? { transitNetwork } : {}),
            notice: snapshotNotice,
          });
          if (complete) {
            extras = complete.then(async (loaded) => {
              listedPlaces = await loadingPlaces;
              if (generation !== initGeneration || !railEngine) return;
              extras = undefined;
              snapshots = dropRouterFiles(loaded);
              try {
                railEngine = railEngine.atWalkSpeed(walkSpeed, loaded);
              } catch (error) {
                // The old engine may not work now, so give the page's new start
                // the demo.
                engineError = error;
                railEngine = null;
                deps.postMessage({ type: "EXTRAS_READY", crimeRates: new Map() });
                return;
              }
              deps.postMessage({
                type: "EXTRAS_READY",
                extras: getExtras(),
                crimeRates: railEngine.getCrimeRates(),
              });
            });
            // Buses need the same files, so they can never arrive first.
            await extras;
            if (generation !== initGeneration) return;
          }
          // Only the bus engine still needs the files, and only until it loads.
          const files = complete ? await complete : initResult.snapshots;
          if (
            initResult.hasBuses &&
            railEngine &&
            baseUrl &&
            bindings &&
            files
          ) {
            void loadBusesInBackground(
              generation,
              baseUrl,
              bindings,
              files,
              railEngine,
            );
          }
          return;
        }

        case "COMPUTE_ISOCHRONE": {
          const { payload } = message;
          const result = selectEngine(payload).computeIsochrone(payload);
          deps.postMessage({
            type: "ISOCHRONE_RESULT",
            payload: {
              ...result,
              requestId: message.payload.requestId,
              snapshotNotice,
              ...(snapshotModes ? { snapshotModes } : {}),
            },
          });
          return;
        }

        case "AREA_TRAVEL": {
          const { requestId, request, options } = message;
          const engine = selectEngine(request);
          const key = JSON.stringify(request);
          latestTravel = requestId;
          // Keep the routes, so new office days or railcards only need prices.
          if (areaRoutes?.engine !== engine || areaRoutes.key !== key) {
            if (!engine.areaRoutes) throw new Error("Area routes unavailable.");
            let routes: AreaRoutes;
            if (engine instanceof WasmEngine) {
              const search = engine.searchAreaRoutes(request);
              let step = search.next();
              for (; !step.done; step = search.next()) {
                // Answer clicks in between, and stop once out of date.
                await new Promise((resolve) => setTimeout(resolve));
                if (requestId !== latestTravel) return;
                // A new speed replaces the engine, even if it then changes back.
                if (engine !== railEngine && engine !== busEngine) return;
              }
              routes = step.value;
            } else routes = engine.areaRoutes(request);
            areaRoutes = { engine, key, routes };
          }
          deps.postMessage({
            type: "AREA_TRAVEL_RESULT",
            requestId,
            areaTravel: getAreaTravel(areaRoutes.routes, {
              ...options,
              times: resolveCommuteTimes(request),
              homebound: isHomebound(request.trip),
            }),
          });
          return;
        }

        case "EXPLAIN_HEX": {
          const explanation = selectEngine(message).explainHex(
            message.h3Index,
            message.mode,
            message.trip,
            message.pinA,
            message.pinB,
            {
              morningArriveMins: message.morningArriveMins,
              eveningDepartMins: message.eveningDepartMins,
            },
            message.accessMode,
            message.maxAccessMins,
            message.quickTripPlaces,
            message.maxChanges,
            message.includeHighSpeed,
          );
          deps.postMessage({
            type: "EXPLAIN_RESULT",
            requestId: message.requestId,
            explanation,
          });
          return;
        }

        case "QUICK_TRIPS": {
          const { requestId, accessMode, maxAccessMins, places } = message;
          const engine = selectEngine(message);
          latestQuickTrips = requestId;
          if (engine instanceof WasmEngine) {
            for (const _ of engine.searchQuickTrips(
              accessMode,
              maxAccessMins,
              places,
            )) {
              // Answer any click or new setting between searches. After timing
              // a ride, give the page long enough to ask about the next one.
              for (let seen = -1, wait = 0; seen !== ridesTimed; wait = 10) {
                seen = ridesTimed;
                await new Promise((resolve) => setTimeout(resolve, wait));
              }
              // The page has already given up on a request it replaced.
              if (requestId !== latestQuickTrips) return;
              // A new speed replaces the engine, even if it then changes back.
              if (engine !== railEngine && engine !== busEngine) return;
            }
          }
          const quickTrips = Object.fromEntries(
            message.h3Indexes.map((id) => [
              id,
              engine.quickCheckTrips(id, accessMode, maxAccessMins, places),
            ]),
          );
          deps.postMessage({ type: "QUICK_TRIPS_RESULT", requestId, quickTrips });
          return;
        }

        case "RIDE_TIMING": {
          const { requestId, numStops, args } = message;
          const engine = [busEngine, railEngine].find(
            (engine) => engine?.numStops === numStops,
          );
          const figures = engine?.timeRide(args) ?? [];
          ridesTimed += 1;
          deps.postMessage({ type: "RIDE_TIMING_RESULT", requestId, figures });
          return;
        }

        case "COMMUTE_BY_TIME": {
          const { requestId, h3Index, request } = message;
          const engine = selectEngine(request);
          if (!(engine instanceof WasmEngine)) throw new Error("No timetable.");
          latestByTime = requestId;
          const searches = engine.commuteByTime(h3Index, request);
          let step = searches.next();
          for (; !step.done; step = searches.next()) {
            // Answer other requests in between, and stop once out of date.
            await new Promise((resolve) => setTimeout(resolve));
            if (requestId !== latestByTime) return;
            // A new speed replaces the engine, even if it then changes back.
            if (engine !== railEngine && engine !== busEngine) return;
          }
          const times = step.value;
          const edgeMins = engine.findTimetableEdge(request.trip);
          deps.postMessage({ type: "COMMUTE_BY_TIME_RESULT", requestId, times, edgeMins });
          return;
        }

        case "BACKUPS": {
          const { requestId, h3Index, request } = message;
          let engine: ReturnType<typeof selectEngine> | undefined;
          let searches: ReturnType<WasmEngine["findBackups"]> | undefined;
          for (;;) {
            // Let everything else finish first, and give the page long enough
            // to ask for more.
            do {
              await new Promise((resolve) => setTimeout(resolve, 10));
              if (requestId !== latestBackups) return;
            } while (othersActive > 0);
            engine ??= selectEngine(request);
            if (!(engine instanceof WasmEngine)) throw new Error("No timetable.");
            // A new speed replaces the engine, even if it then changes back.
            if (engine !== railEngine && engine !== busEngine) return;
            searches ??= engine.findBackups(h3Index, request);
            const step = searches.next();
            if (!step.done) continue;
            const workplaces = step.value;
            const edgeMins = engine.findTimetableEdge(request.trip);
            deps.postMessage({ type: "BACKUPS_RESULT", requestId, workplaces, edgeMins });
            return;
          }
        }

        case "NEAREST_PLACES": {
          const { requestId, h3Indexes } = message;
          const lookup = await getPlaces();
          const places = Object.fromEntries(
            h3Indexes.map((id) => [id, lookup?.(id) ?? {}]),
          );
          deps.postMessage({ type: "NEAREST_PLACES_RESULT", requestId, places });
          return;
        }

        case "LAST_TRAINS": {
          const { requestId, h3Indexes, search } = message;
          // Leave out buses, whose night routes this timetable doesn't have.
          const engine = selectEngine({ includeBuses: false });
          // Find the walks before the download, as the walking speed may change
          // while it runs.
          const fromSoho = { ...search, pin: hubToPinInput(getOfficeHub("soho")) };
          const trips = h3Indexes.map((id) =>
            engine instanceof WasmEngine
              ? {
                  weeknight: engine.lateTrip(id, search),
                  saturday: engine.lateTrip(id, fromSoho),
                }
              : undefined,
          );
          const late = await getLate();
          const lastTrains = Object.fromEntries(
            trips.map((trip, i) => [h3Indexes[i]!, trip && late?.(trip, search)]),
          );
          deps.postMessage({ type: "LAST_TRAINS_RESULT", requestId, lastTrains });
          return;
        }
      }
    } catch (error) {
      const requestId =
        message.type === "COMPUTE_ISOCHRONE"
          ? message.payload.requestId
          : message.requestId;
      deps.postMessage({
        type: "ERROR",
        requestId,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      releaseInit?.();
      if (message.type !== "BACKUPS") othersActive -= 1;
    }
  };
}

if (
  typeof self !== "undefined" &&
  typeof self.addEventListener === "function" &&
  typeof self.postMessage === "function"
) {
  const handleMessage = createRouterWorkerHandler({
    postMessage: (message) =>
      self.postMessage(
        message.type === "ISOCHRONE_RESULT"
          ? packIsochrone(message.payload)
          : message,
      ),
  });
  self.addEventListener("message", (event: MessageEvent<WorkerRequest>) => {
    void handleMessage(event.data);
  });
}
