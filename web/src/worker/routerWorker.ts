import { cellToLatLng, isValidCell } from "h3-js";
import type { PlaceRow } from "./areaPlaces";
import areaPlacesUrl from "./areaPlaces.json?url";
import { sha256 } from "./compactFiles";
import { LondonDemoEngine } from "./demoEngine";
import { buildHexGeometryBatch } from "./hexGeometry";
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
  DEFAULT_ACCESS_MODE,
  getOfficeHub,
  hasWay,
  hubToPinInput,
  isHomebound,
  resolveCommuteTimes,
  type AccessMode,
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
const RIDE_QUIET_MS = 10;
const BACKUPS_QUIET_MS = 10;

const nextTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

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

/** Hash neighbourhood.bin into its 32-byte digest so the raw buffer can be freed. */
function digestNeighbourhood(
  bytes: Uint8Array | undefined,
): Promise<Uint8Array | undefined> | undefined {
  if (!bytes || !globalThis.crypto?.subtle) return undefined;
  return sha256(bytes).catch(() => undefined);
}

/**
 * Create an isolated, unit-testable worker message handler with injectable
 * snapshot loader and WASM importer dependencies.
 */
export function createRouterWorkerHandler(
  deps: RouterWorkerDeps,
): (message: WorkerRequest) => Promise<void> {
  // Instantiate the demo network lazily so WASM sessions never pay its heap cost.
  let demoEngine = deps.demoEngine;
  const getDemoEngine = () => (demoEngine ??= new LondonDemoEngine());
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
  let walkSpeedGeneration = 0;
  let extras: Promise<void> | undefined;
  let engineError: unknown;
  let latestIsochrone = 0;
  let activeSource: EngineSource = "demo";
  let areaRoutes:
    | { readonly engine: unknown; readonly key: string; readonly routes: AreaRoutes }
    | undefined;
  let latestQuickTrips = 0;
  let quickTripsActive = 0;
  let quickTripsIdleWaiters: (() => void)[] = [];
  let activeQuickTrips:
    | {
        readonly engine: WasmEngine;
        readonly speedGen: number;
        readonly key: string;
        requestId: number;
        h3Indexes: readonly string[];
        readonly done: Promise<void>;
      }
    | undefined;
  let ridesTimed = 0;
  let rideQuietTimer: ReturnType<typeof setTimeout> | undefined;
  let rideQuietWaiters: (() => void)[] = [];
  let latestByTime = 0;
  let latestTravel = 0;
  let latestBackups = 0;
  /** Sorted H3 batches already sent to the page (avoids a 32k string Set). */
  const sentSorted: (readonly string[])[] = [];
  const sentTables = new WeakSet<readonly string[]>();
  /** Fallback Set for unsorted batches (only used outside sorted WASM tables). */
  const sentFallback = new Set<string>();

  function isStrictlySorted(ids: readonly string[]): boolean {
    for (let i = 1; i < ids.length; i++) {
      if (ids[i]! <= ids[i - 1]!) return false;
    }
    return true;
  }

  function isStrictlySortedCells(
    cells: readonly { readonly h3Index: string }[],
  ): boolean {
    for (let i = 1; i < cells.length; i++) {
      if (cells[i]!.h3Index <= cells[i - 1]!.h3Index) return false;
    }
    return true;
  }

  function hasInSorted(target: string): boolean {
    for (let b = 0; b < sentSorted.length; b++) {
      const list = sentSorted[b]!;
      let lo = 0;
      let hi = list.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const val = list[mid]!;
        if (val === target) return true;
        if (val < target) lo = mid + 1;
        else hi = mid - 1;
      }
    }
    return false;
  }

  function collectHexGeometry(
    cells: readonly { readonly h3Index: string }[],
    engine: unknown,
    accessMode: AccessMode = DEFAULT_ACCESS_MODE,
  ) {
    const count = cells.length;
    if (count === 0) return undefined;
    if (engine instanceof WasmEngine) {
      const walkIndices = engine.getWalkIndices();
      const matchesWalk =
        accessMode === "walk" &&
        engine.isWalkTableSorted() &&
        count === walkIndices.length &&
        cells[0]!.h3Index === walkIndices[0] &&
        cells[count - 1]!.h3Index === walkIndices[count - 1];
      if (matchesWalk && sentTables.has(walkIndices)) {
        return undefined;
      }
      if (sentSorted.length === 0 && sentFallback.size === 0) {
        if (matchesWalk) {
          sentTables.add(walkIndices);
          sentSorted.push(walkIndices);
          return buildHexGeometryBatch(walkIndices, {
            omitIndexes: true,
            sorted: true,
            precomputedCenters: engine.getWalkLatLngs(),
          });
        }
        const ids = cells.map((cell) => cell.h3Index);
        const sorted = isStrictlySorted(ids);
        if (sorted) sentSorted.push(ids);
        else for (const id of ids) sentFallback.add(id);
        return buildHexGeometryBatch(ids, {
          omitIndexes: true,
          sorted,
          getCenter: sorted ? engine.buildCenterLookup() : undefined,
        });
      }
      if (sentFallback.size === 0 && isStrictlySortedCells(cells)) {
        // Two-pointer scan against each previously sent sorted batch.
        const cursors = new Int32Array(sentSorted.length);
        const unseen: string[] = [];
        for (let i = 0; i < count; i++) {
          const id = cells[i]!.h3Index;
          let seen = false;
          for (let b = 0; b < sentSorted.length; b++) {
            const list = sentSorted[b]!;
            let c = cursors[b]!;
            while (c < list.length && list[c]! < id) c += 1;
            cursors[b] = c;
            if (c < list.length && list[c] === id) {
              seen = true;
              break;
            }
          }
          if (!seen) unseen.push(id);
        }
        if (matchesWalk) sentTables.add(walkIndices);
        if (unseen.length === 0) return undefined;
        sentSorted.push(unseen);
        return buildHexGeometryBatch(unseen, {
          omitIndexes: unseen.length === count,
          sorted: true,
          getCenter: engine.buildCenterLookup(),
        });
      }
    }

    const unseen: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = cells[i]!.h3Index;
      if (!sentFallback.has(id) && !hasInSorted(id)) {
        unseen.push(id);
      }
    }
    if (unseen.length === 0) return undefined;
    const sorted = isStrictlySorted(unseen);
    if (sorted) sentSorted.push(unseen);
    else for (const id of unseen) sentFallback.add(id);
    return buildHexGeometryBatch(unseen, {
      omitIndexes: unseen.length === count,
      sorted,
    });
  }
  /** Requests under way, apart from any for backups. */
  let othersActive = 0;
  let othersIdleWaiters: (() => void)[] = [];
  let backupsQuietTimer: ReturnType<typeof setTimeout> | undefined;
  let backupsQuietWaiters: ((quiet: boolean) => void)[] = [];

  const wakeQuickTripsWaiters = () => {
    const waiters = quickTripsIdleWaiters;
    quickTripsIdleWaiters = [];
    for (const wake of waiters) wake();
  };
  const waitForQuickTrips = () =>
    quickTripsActive === 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => quickTripsIdleWaiters.push(resolve));

  const clearRideQuiet = () => {
    if (rideQuietTimer !== undefined) {
      clearTimeout(rideQuietTimer);
      rideQuietTimer = undefined;
    }
    const waiters = rideQuietWaiters;
    rideQuietWaiters = [];
    for (const wake of waiters) wake();
  };
  const bumpRideQuiet = () => {
    if (rideQuietTimer === undefined) return;
    clearTimeout(rideQuietTimer);
    rideQuietTimer = setTimeout(clearRideQuiet, RIDE_QUIET_MS);
  };
  const waitForRidesQuiet = () =>
    new Promise<void>((resolve) => {
      rideQuietWaiters.push(resolve);
      if (rideQuietTimer === undefined) {
        rideQuietTimer = setTimeout(clearRideQuiet, RIDE_QUIET_MS);
      }
    });

  const wakeOthersIdle = () => {
    const waiters = othersIdleWaiters;
    othersIdleWaiters = [];
    for (const wake of waiters) wake();
  };
  const waitForOthersIdle = () =>
    othersActive === 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => othersIdleWaiters.push(resolve));

  const finishBackupsQuiet = (quiet: boolean) => {
    if (backupsQuietTimer !== undefined) {
      clearTimeout(backupsQuietTimer);
      backupsQuietTimer = undefined;
    }
    const waiters = backupsQuietWaiters;
    backupsQuietWaiters = [];
    for (const wake of waiters) wake(quiet);
  };
  const clearBackupsQuiet = () => finishBackupsQuiet(false);
  const waitForBackupsQuiet = () =>
    new Promise<boolean>((resolve) => {
      backupsQuietWaiters.push(resolve);
      if (backupsQuietTimer === undefined) {
        backupsQuietTimer = setTimeout(
          () => finishBackupsQuiet(true),
          BACKUPS_QUIET_MS,
        );
      }
    });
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
    return engine ?? getDemoEngine();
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
          sharedFrom: sourceRailEngine,
          ...(expectedCycleStopNames ? { expectedCycleStopNames } : {}),
        },
      );
      busEngine = nextBusEngine;
      if (areaRoutes && areaRoutes.engine !== busEngine) {
        areaRoutes = undefined;
      }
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
      if (message.walkSpeed === walkSpeed) return;
      walkSpeed = message.walkSpeed;
      walkSpeedGeneration += 1;
      // These belong to an engine that nothing uses at the new speed.
      areaRoutes = undefined;
      clearRideQuiet();
      wakeQuickTripsWaiters();
      return;
    }
    if (message.type === "DROP_BACKUPS") {
      latestBackups = 0;
      wakeOthersIdle();
      clearBackupsQuiet();
      return;
    }
    if (message.type === "CELLS_TO_LAT_LNG") {
      try {
        const centers = new Float64Array(message.h3Indexes.length * 2);
        for (let i = 0; i < message.h3Indexes.length; i++) {
          const h3Index = message.h3Indexes[i]!;
          if (!isValidCell(h3Index)) {
            throw new Error(`Invalid H3 cell: ${h3Index}`);
          }
          const [lat, lng] = cellToLatLng(h3Index);
          centers[i * 2] = lat;
          centers[i * 2 + 1] = lng;
        }
        deps.postMessage({
          type: "CELLS_TO_LAT_LNG_RESULT",
          requestId: message.requestId,
          h3Indexes: [...message.h3Indexes],
          centers,
        });
      } catch (error) {
        deps.postMessage({
          type: "ERROR",
          requestId: message.requestId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    if (message.type === "BACKUPS") {
      latestBackups = message.requestId;
      wakeOthersIdle();
      clearBackupsQuiet();
    } else {
      othersActive += 1;
      clearBackupsQuiet();
    }
    try {
      const { requestId: isochroneId = 0, isTrial = false } =
        message.type === "COMPUTE_ISOCHRONE" ? message.payload : {};
      latestIsochrone = isochroneId || latestIsochrone;
      if (isochroneId && !isTrial) {
        latestByTime = latestBackups = latestTravel = 0;
        areaRoutes = undefined;
        wakeQuickTripsWaiters();
        wakeOthersIdle();
        clearBackupsQuiet();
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
          areaRoutes = undefined;
          latestTravel = 0;
          extras = undefined;
          const initResult = await tryInitWasmEngine(message.config);
          if (generation !== initGeneration) {
            return;
          }
          railEngine = initResult.railEngine;
          activeSource = initResult.source;
          snapshotNotice = initResult.notice;
          snapshotModes = initResult.modes;
          const { baseUrl, bindings } = initResult;
          const complete = initResult.snapshots?.complete;
          // Hash neighbourhood.bin immediately and drop the raw 2 MB buffer.
          let neighbourhoodDigest = digestNeighbourhood(
            initResult.snapshots?.neighbourhoodBytes,
          );
          // The requests that follow keep these, so leave out the large files.
          let snapshots =
            initResult.snapshots && {
              ...dropRouterFiles(initResult.snapshots),
              neighbourhoodBytes: undefined,
            };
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
            const digest = await neighbourhoodDigest;
            const lookup = await load(baseUrl, {
              ...snapshots,
              neighbourhoodBytes: undefined,
              ...(digest ? { neighbourhoodDigest: digest } : {}),
            });
            // Only the check on that download needs the digest.
            neighbourhoodDigest = undefined;
            return lookup;
          });
          getLate = loadOnce(async () => {
            const manifest = snapshots?.manifest;
            return baseUrl && bindings && manifest
              ? loadLastTrains(baseUrl, manifest, bindings)
              : undefined;
          });
          // Start this only now, so that it doesn't slow the first map.
          const loadingPlaces = railEngine
            ? (deps.loadAreaPlaces ?? loadAreaPlaces)()
            : [];
          let listedPlaces = complete ? [] : await loadingPlaces;
          if (generation !== initGeneration) return;
          const transitNetwork =
            railEngine !== null
              ? initResult.transitNetwork
              : getDemoEngine().getTransitNetwork?.();
          const getExtras = (): SnapshotExtras => {
            const areaFigures = (railEngine ?? getDemoEngine()).getAreaFigures?.();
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
              neighbourhoodDigest = digestNeighbourhood(
                loaded.neighbourhoodBytes,
              );
              snapshots = {
                ...dropRouterFiles(loaded),
                neighbourhoodBytes: undefined,
              };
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
              { ...files, neighbourhoodBytes: undefined },
              railEngine,
            );
          }
          return;
        }

        case "COMPUTE_ISOCHRONE": {
          const { payload } = message;
          const engine = selectEngine(payload);
          const result = engine.computeIsochrone(payload);
          const hexGeometry = collectHexGeometry(
            result.cells,
            engine,
            payload.accessMode,
          );
          deps.postMessage({
            type: "ISOCHRONE_RESULT",
            payload: {
              ...result,
              ...(hexGeometry ? { hexGeometry } : {}),
              requestId: message.payload.requestId,
              snapshotNotice,
              ...(snapshotModes ? { snapshotModes } : {}),
            },
          });
          return;
        }

        case "AREA_TRAVEL": {
          const { requestId, request, options } = message;
          const speedGen = walkSpeedGeneration;
          const engine = selectEngine(request);
          const key = JSON.stringify(request);
          latestTravel = requestId;
          wakeQuickTripsWaiters();
          // Keep the routes, so new office days or railcards only need prices.
          if (areaRoutes?.engine !== engine || areaRoutes.key !== key) {
            if (!engine.areaRoutes) throw new Error("Area routes unavailable.");
            let routes: AreaRoutes;
            if (engine instanceof WasmEngine) {
              const search = engine.searchAreaRoutes(request);
              let step = search.next();
              for (; !step.done; step = search.next()) {
                // Answer clicks and quick trips in between, and stop once out of date.
                await nextTurn();
                while (
                  quickTripsActive > 0 &&
                  requestId === latestTravel &&
                  speedGen === walkSpeedGeneration
                ) {
                  await waitForQuickTrips();
                }
                if (requestId !== latestTravel) return;
                // A new speed replaces the engine, even if it then changes back.
                if (
                  speedGen !== walkSpeedGeneration ||
                  (engine !== railEngine && engine !== busEngine)
                ) {
                  return;
                }
              }
              routes = step.value;
              await nextTurn();
              while (
                quickTripsActive > 0 &&
                requestId === latestTravel &&
                speedGen === walkSpeedGeneration
              ) {
                await waitForQuickTrips();
              }
              if (requestId !== latestTravel) return;
              if (
                speedGen !== walkSpeedGeneration ||
                (engine !== railEngine && engine !== busEngine)
              ) {
                return;
              }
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
          const speedGen = walkSpeedGeneration;
          const engine = selectEngine(message);
          latestQuickTrips = requestId;
          if (engine instanceof WasmEngine) {
            const key = JSON.stringify([accessMode, maxAccessMins, places]);
            // Continue an in-flight search for the same places instead of
            // restarting from preset 0 when the user clicks another area.
            if (
              activeQuickTrips &&
              activeQuickTrips.engine === engine &&
              activeQuickTrips.speedGen === speedGen &&
              activeQuickTrips.key === key
            ) {
              activeQuickTrips.requestId = requestId;
              activeQuickTrips.h3Indexes = message.h3Indexes;
              await activeQuickTrips.done;
              return;
            }
            clearRideQuiet();
            let finish!: () => void;
            const done = new Promise<void>((resolve) => {
              finish = resolve;
            });
            const job = {
              engine,
              speedGen,
              key,
              requestId,
              h3Indexes: message.h3Indexes,
              done,
            };
            activeQuickTrips = job;
            quickTripsActive += 1;
            try {
              for (const _ of engine.searchQuickTrips(
                accessMode,
                maxAccessMins,
                places,
              )) {
                // Answer any click or new setting between searches. After timing
                // a ride, wait briefly for follow-up rides in the same burst.
                const ridesBefore = ridesTimed;
                await nextTurn();
                if (job.requestId !== latestQuickTrips) return;
                if (
                  speedGen !== walkSpeedGeneration ||
                  (engine !== railEngine && engine !== busEngine)
                ) {
                  return;
                }
                if (ridesTimed !== ridesBefore) {
                  await waitForRidesQuiet();
                  // The page has already given up on a request it replaced.
                  if (job.requestId !== latestQuickTrips) return;
                  // A new speed replaces the engine, even if it then changes back.
                  if (
                    speedGen !== walkSpeedGeneration ||
                    (engine !== railEngine && engine !== busEngine)
                  ) {
                    return;
                  }
                }
              }
              const quickTrips = Object.fromEntries(
                job.h3Indexes.map((id) => [
                  id,
                  engine.quickCheckTrips(id, accessMode, maxAccessMins, places),
                ]),
              );
              deps.postMessage({
                type: "QUICK_TRIPS_RESULT",
                requestId: job.requestId,
                quickTrips,
              });
              return;
            } catch (error) {
              deps.postMessage({
                type: "ERROR",
                requestId: job.requestId,
                message: error instanceof Error ? error.message : String(error),
              });
              return;
            } finally {
              if (activeQuickTrips === job) activeQuickTrips = undefined;
              quickTripsActive -= 1;
              if (quickTripsActive === 0) wakeQuickTripsWaiters();
              finish();
            }
          }
          clearRideQuiet();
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
          bumpRideQuiet();
          deps.postMessage({ type: "RIDE_TIMING_RESULT", requestId, figures });
          return;
        }

        case "COMMUTE_BY_TIME": {
          const { requestId, h3Index, request } = message;
          const speedGen = walkSpeedGeneration;
          const engine = selectEngine(request);
          if (!(engine instanceof WasmEngine)) throw new Error("No timetable.");
          latestByTime = requestId;
          wakeQuickTripsWaiters();
          while (
            quickTripsActive > 0 &&
            requestId === latestByTime &&
            speedGen === walkSpeedGeneration
          ) {
            await waitForQuickTrips();
          }
          if (requestId !== latestByTime) return;
          if (
            speedGen !== walkSpeedGeneration ||
            (engine !== railEngine && engine !== busEngine)
          ) {
            return;
          }
          const searches = engine.commuteByTime(h3Index, request);
          let step = searches.next();
          for (; !step.done; step = searches.next()) {
            // Answer clicks and quick trips in between, and stop once out of date.
            await nextTurn();
            while (
              quickTripsActive > 0 &&
              requestId === latestByTime &&
              speedGen === walkSpeedGeneration
            ) {
              await waitForQuickTrips();
            }
            if (requestId !== latestByTime) return;
            // A new speed replaces the engine, even if it then changes back.
            if (
              speedGen !== walkSpeedGeneration ||
              (engine !== railEngine && engine !== busEngine)
            ) {
              return;
            }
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
            while (othersActive > 0) {
              await waitForOthersIdle();
              if (requestId !== latestBackups) return;
            }
            const quiet = await waitForBackupsQuiet();
            if (requestId !== latestBackups) return;
            if (!quiet || othersActive > 0) continue;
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
      if (message.type !== "BACKUPS") {
        othersActive -= 1;
        if (othersActive === 0) wakeOthersIdle();
      }
    }
  };
}

if (
  typeof self !== "undefined" &&
  typeof self.addEventListener === "function" &&
  typeof self.postMessage === "function"
) {
  const handleMessage = createRouterWorkerHandler({
    postMessage: (message) => {
      if (message.type === "ISOCHRONE_RESULT") {
        const packed = packIsochrone(message.payload);
        const geo = packed.payload.hexGeometry;
        if (geo) {
          self.postMessage(packed, [geo.centers.buffer, geo.corners.buffer]);
        } else {
          self.postMessage(packed);
        }
        return;
      }
      if (message.type === "CELLS_TO_LAT_LNG_RESULT") {
        self.postMessage(message, [message.centers.buffer]);
        return;
      }
      self.postMessage(message);
    },
  });
  self.addEventListener("message", (event: MessageEvent<WorkerRequest>) => {
    void handleMessage(event.data);
  });
}
