import {
  registerHexCenters,
  registerHexGeometry,
} from "../shared/h3";
import type { TravelOptions } from "../ui/travelMenus";
import {
  extractPackedH3Indexes,
  unpackIsochrone,
  type PackedIsochrone,
} from "./isochroneReply";
import type { RideFigures, RideTimingArgs } from "./rideTiming";
import type {
  AccessMode,
  AreaRoutesRequest,
  Backups,
  CommuteByTime,
  AreaTravel,
  EngineSource,
  HexExplanation,
  IsochroneRequest,
  IsochroneResponse,
  LastTrainSearch,
  LastTrains,
  LoadFailure,
  MaxChanges,
  NearestPlaces,
  PinInput,
  QuickCheckTrips,
  ReliabilityMode,
  SnapshotExtras,
  TransitNetworkOverlay,
  WalkSpeed,
  WeekdayTrip,
  WorkerInitConfig,
  WorkerRequest,
  WorkerResponse,
} from "./types";

export class SupersededRequestError extends Error {
  public readonly requestId: number;

  constructor(requestId: number) {
    super(`Request ${requestId} was superseded by a newer request.`);
    this.name = "SupersededRequestError";
    this.requestId = requestId;
  }
}

interface PendingEntry<T> {
  readonly requestId: number;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

/**
 * Latest-wins request sequencer for interactive slider and pin queries.
 * Issuing a newer request supersedes older in-flight requests in the same channel.
 */
export class LatestWinsSequencer<T> {
  private latestId = 0;
  private pending = new Map<number, PendingEntry<T>>();

  public enqueue(requestId: number): Promise<T> {
    for (const [id, entry] of this.pending.entries()) {
      if (id < requestId) {
        this.pending.delete(id);
        entry.reject(new SupersededRequestError(id));
      }
    }

    if (requestId > this.latestId) {
      this.latestId = requestId;
    }

    return new Promise<T>((resolve, reject) => {
      this.pending.set(requestId, { requestId, resolve, reject });
    });
  }

  public resolve(requestId: number, value: T): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) {
      return false;
    }
    this.pending.delete(requestId);
    if (requestId < this.latestId) {
      entry.reject(new SupersededRequestError(requestId));
      return false;
    }
    entry.resolve(value);
    return true;
  }

  public reject(requestId: number, error: Error): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) {
      return false;
    }
    this.pending.delete(requestId);
    entry.reject(error);
    return true;
  }

  public getLatestId(): number {
    return this.latestId;
  }

  public pendingCount(): number {
    return this.pending.size;
  }

  public clear(reason: Error): void {
    for (const entry of this.pending.values()) {
      entry.reject(reason);
    }
    this.pending.clear();
  }
}

export interface WorkerPortLike {
  postMessage(message: WorkerRequest): void;
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<WorkerResponse>) => void,
  ): void;
  addEventListener(type: "error", listener: (event: Event) => void): void;
  addEventListener(
    type: "messageerror",
    listener: (event: MessageEvent) => void,
  ): void;
  terminate(): void;
}

export interface InitAck extends SnapshotExtras {
  readonly engineSource: EngineSource;
  readonly failure?: LoadFailure;
  readonly hasDrives?: boolean;
  readonly hasBuses?: boolean;
  readonly hasHighSpeed?: boolean;
  readonly extrasLoading?: boolean;
  readonly transitNetwork?: TransitNetworkOverlay;
  readonly notice?: string;
}

type ExtrasReadyListener = (
  extras: SnapshotExtras | undefined,
  crimeRates: ReadonlyMap<string, number>,
) => void;

/**
 * Typed Promise wrapper around the routing Web Worker with latest-wins
 * sequencing for isochrone and hex explanation requests.
 */
export class RouterWorkerClient {
  private readonly worker: WorkerPortLike;
  private nextRequestId = 1;
  private walkSpeed: WalkSpeed = "normal";
  private readonly initPending = new Map<
    number,
    { resolve: (ack: InitAck) => void; reject: (err: Error) => void }
  >();
  private readonly isochroneSeq = new LatestWinsSequencer<IsochroneResponse>();
  private readonly areaTravelSeq = new LatestWinsSequencer<AreaTravel>();
  private readonly explainSeq = new LatestWinsSequencer<HexExplanation>();
  private readonly homeSeq = new LatestWinsSequencer<HexExplanation>();
  private readonly quickTripsSeq = new LatestWinsSequencer<
    Readonly<Record<string, QuickCheckTrips>>
  >();
  private readonly placesSeq = new LatestWinsSequencer<
    Readonly<Record<string, NearestPlaces>>
  >();
  private readonly lastTrainsSeq = new LatestWinsSequencer<
    Readonly<Record<string, LastTrains | undefined>>
  >();
  private readonly ridePending = new Map<
    number,
    (figures: RideFigures) => void
  >();
  private readonly cellsToLatLngPending = new Map<
    number,
    {
      readonly resolve: (centers: Float64Array) => void;
      readonly reject: (err: Error) => void;
    }
  >();
  private readonly byTimeSeq = new LatestWinsSequencer<CommuteByTime>();
  private readonly backupsSeq = new LatestWinsSequencer<Backups>();
  private readonly busesReadyListeners = new Set<(available: boolean) => void>();
  private extrasReadyListener?: ExtrasReadyListener;

  constructor(worker?: WorkerPortLike) {
    this.worker =
      worker ??
      new Worker(new URL("./routerWorker.ts", import.meta.url), {
        type: "module",
      });

    this.worker.addEventListener("message", (event) => {
      this.handleMessage(event.data);
    });
    this.worker.addEventListener("error", (event) => {
      const detail =
        "message" in event &&
        typeof event.message === "string" &&
        event.message.length > 0
          ? event.message
          : "Router worker encountered an unexpected error.";
      this.rejectAllPending(new Error(detail));
    });
    this.worker.addEventListener("messageerror", () => {
      this.rejectAllPending(
        new Error("Router worker failed to deserialize a message."),
      );
    });
  }

  public init(config: WorkerInitConfig = {}): Promise<InitAck> {
    const requestId = this.allocateId();
    return new Promise<InitAck>((resolve, reject) => {
      this.initPending.set(requestId, { resolve, reject });
      this.worker.postMessage({
        type: "INIT",
        requestId,
        config,
      });
    });
  }

  /** Set the walking speed behind every request that follows. */
  public setWalkSpeed(walkSpeed: WalkSpeed): void {
    if (walkSpeed === this.walkSpeed) return;
    this.walkSpeed = walkSpeed;
    this.worker.postMessage({ type: "SET_WALK_SPEED", walkSpeed });
  }

  public computeIsochrone(
    params: Omit<IsochroneRequest, "requestId">,
  ): Promise<IsochroneResponse> {
    const requestId = this.allocateId();
    const promise = this.isochroneSeq.enqueue(requestId);
    this.worker.postMessage({
      type: "COMPUTE_ISOCHRONE",
      payload: {
        ...params,
        requestId,
      },
    });
    return promise;
  }

  /** Price the route that details would show for every area. */
  public areaTravel(
    request: AreaRoutesRequest,
    options: TravelOptions,
  ): Promise<AreaTravel> {
    const requestId = this.allocateId();
    const promise = this.areaTravelSeq.enqueue(requestId);
    this.worker.postMessage({
      type: "AREA_TRAVEL",
      requestId,
      request,
      options,
    });
    return promise;
  }

  public explainHex(params: {
    readonly h3Index: string;
    readonly mode: ReliabilityMode;
    readonly trip: WeekdayTrip;
    readonly pinA: PinInput;
    readonly pinB: PinInput | null;
    readonly morningArriveMins?: number;
    readonly eveningDepartMins?: number;
    readonly accessMode?: AccessMode;
    readonly maxAccessMins?: number;
    readonly maxChanges: MaxChanges;
    readonly includeBuses?: boolean;
    readonly includeHighSpeed?: boolean;
    readonly quickTripPlaces?: readonly PinInput[];
  }): Promise<HexExplanation> {
    const requestId = this.allocateId();
    const promise = this.explainSeq.enqueue(requestId);
    this.worker.postMessage({
      type: "EXPLAIN_HEX",
      requestId,
      ...params,
    });
    return promise;
  }

  /** Explain home without cancelling an area that is being opened. */
  public explainHome(
    params: Parameters<RouterWorkerClient["explainHex"]>[0],
  ): Promise<HexExplanation> {
    const requestId = this.allocateId();
    const promise = this.homeSeq.enqueue(requestId);
    this.worker.postMessage({ type: "EXPLAIN_HEX", requestId, ...params });
    return promise;
  }

  /** Time quick trips for areas whose workplace routes are already known. */
  public quickTrips(
    params: Omit<
      Extract<WorkerRequest, { type: "QUICK_TRIPS" }>,
      "type" | "requestId"
    >,
  ): Promise<Readonly<Record<string, QuickCheckTrips>>> {
    const requestId = this.allocateId();
    const promise = this.quickTripsSeq.enqueue(requestId);
    this.worker.postMessage({ type: "QUICK_TRIPS", requestId, ...params });
    return promise;
  }

  /** Say how often one ride leaves, with no figures if that fails. */
  public timeRide(
    numStops: number,
    args: RideTimingArgs,
  ): Promise<RideFigures> {
    const requestId = this.allocateId();
    this.worker.postMessage({ type: "RIDE_TIMING", requestId, numStops, args });
    return new Promise((resolve) => this.ridePending.set(requestId, resolve));
  }

  private finishRide(requestId: number, figures: RideFigures = []): void {
    this.ridePending.get(requestId)?.(figures);
    this.ridePending.delete(requestId);
  }

  /** Name the places behind areas' walking times, loading them if needed. */
  public nearestPlaces(
    h3Indexes: readonly string[],
  ): Promise<Readonly<Record<string, NearestPlaces>>> {
    const requestId = this.allocateId();
    const promise = this.placesSeq.enqueue(requestId);
    this.worker.postMessage({ type: "NEAREST_PLACES", requestId, h3Indexes });
    return promise;
  }

  /** Find areas' last trains home, loading the late timetable if needed. */
  public lastTrains(
    h3Indexes: readonly string[],
    search: LastTrainSearch,
  ): Promise<Readonly<Record<string, LastTrains | undefined>>> {
    const requestId = this.allocateId();
    const promise = this.lastTrainsSeq.enqueue(requestId);
    this.worker.postMessage({ type: "LAST_TRAINS", requestId, h3Indexes, search });
    return promise;
  }

  /** Time an area's commute at each time on offer for the trip. */
  public commuteByTime(
    h3Index: string,
    request: AreaRoutesRequest,
  ): Promise<CommuteByTime> {
    const requestId = this.allocateId();
    const promise = this.byTimeSeq.enqueue(requestId);
    this.worker.postMessage({ type: "COMMUTE_BY_TIME", requestId, h3Index, request });
    return promise;
  }

  /**
   * Find an area's best journey without each service that it uses. The worker
   * does this after everything else, so ask once the area's details show.
   */
  public findBackups(
    h3Index: string,
    request: AreaRoutesRequest,
  ): Promise<Backups> {
    const requestId = this.allocateId();
    const promise = this.backupsSeq.enqueue(requestId);
    this.worker.postMessage({ type: "BACKUPS", requestId, h3Index, request });
    return promise;
  }

  /** Stop looking for backups, as nobody is waiting for them any more. */
  public dropBackups(): void {
    this.backupsSeq.clear(new SupersededRequestError(this.backupsSeq.getLatestId()));
    this.worker.postMessage({ type: "DROP_BACKUPS" });
  }

  /** Resolve H3 cell indices to packed [lat, lng] centres via the router worker. */
  public cellsToLatLng(h3Indexes: readonly string[]): Promise<Float64Array> {
    if (h3Indexes.length === 0) return Promise.resolve(new Float64Array(0));
    const requestId = this.allocateId();
    return new Promise<Float64Array>((resolve, reject) => {
      this.cellsToLatLngPending.set(requestId, { resolve, reject });
      this.worker.postMessage({
        type: "CELLS_TO_LAT_LNG",
        requestId,
        h3Indexes,
      });
    });
  }

  /** Set what to do once the files left out of the first map are ready. */
  public onExtrasReady(listener: ExtrasReadyListener): void {
    this.extrasReadyListener = listener;
  }

  public onBusesReady(listener: (available: boolean) => void): () => void {
    this.busesReadyListeners.add(listener);
    return () => {
      this.busesReadyListeners.delete(listener);
    };
  }

  public dispose(): void {
    this.busesReadyListeners.clear();
    this.rejectAllPending(new Error("Router worker disposed."));
    this.worker.terminate();
  }

  private rejectAllPending(err: Error): void {
    for (const pending of this.initPending.values()) {
      pending.reject(err);
    }
    this.initPending.clear();
    this.isochroneSeq.clear(err);
    this.areaTravelSeq.clear(err);
    this.explainSeq.clear(err);
    this.homeSeq.clear(err);
    this.quickTripsSeq.clear(err);
    this.placesSeq.clear(err);
    this.lastTrainsSeq.clear(err);
    for (const id of [...this.ridePending.keys()]) this.finishRide(id);
    for (const pending of this.cellsToLatLngPending.values()) {
      pending.reject(err);
    }
    this.cellsToLatLngPending.clear();
    this.byTimeSeq.clear(err);
    this.backupsSeq.clear(err);
  }

  private allocateId(): number {
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    return id;
  }

  private handleMessage(message: WorkerResponse | PackedIsochrone): void {
    switch (message.type) {
      case "INIT_READY": {
        const pending = this.initPending.get(message.requestId);
        if (pending) {
          this.initPending.delete(message.requestId);
          pending.resolve({
            engineSource: message.engineSource,
            ...(message.failure ? { failure: message.failure } : {}),
            ...(message.hasCycles !== undefined
              ? { hasCycles: message.hasCycles }
              : {}),
            ...(message.hasDrives ? { hasDrives: true } : {}),
            ...(message.hasBuses !== undefined
              ? { hasBuses: message.hasBuses }
              : {}),
            ...(message.hasHighSpeed ? { hasHighSpeed: true } : {}),
            ...(message.hasPlaces ? { hasPlaces: true } : {}),
            ...(message.hasLateTrains ? { hasLateTrains: true } : {}),
            ...(message.extrasLoading ? { extrasLoading: true } : {}),
            ...(message.hasCrime !== undefined
              ? { hasCrime: message.hasCrime }
              : {}),
            ...(message.areaFigures !== undefined
              ? { areaFigures: message.areaFigures }
              : {}),
            ...(message.transitNetwork !== undefined
              ? { transitNetwork: message.transitNetwork }
              : {}),
            notice: message.notice,
          });
        }
        return;
      }

      case "EXTRAS_READY": {
        this.extrasReadyListener?.(message.extras, message.crimeRates);
        return;
      }

      case "BUSES_READY": {
        for (const listener of this.busesReadyListeners) {
          listener(message.available);
        }
        return;
      }

      case "ISOCHRONE_RESULT": {
        const hexGeometry = message.payload.hexGeometry;
        const { requestId } = message.payload;
        if (requestId !== this.isochroneSeq.getLatestId()) {
          if (hexGeometry) {
            const ids =
              hexGeometry.h3Indexes ??
              ("fields" in message
                ? extractPackedH3Indexes(message)
                : message.payload.cells.map((cell) => cell.h3Index));
            registerHexGeometry(hexGeometry, ids);
          }
          return;
        }
        const unpacked =
          "fields" in message ? unpackIsochrone(message) : message.payload;
        if (hexGeometry) {
          registerHexGeometry(
            hexGeometry,
            hexGeometry.h3Indexes ??
              unpacked.cells.map((cell) => cell.h3Index),
          );
        }
        this.isochroneSeq.resolve(requestId, unpacked);
        return;
      }

      case "AREA_TRAVEL_RESULT": {
        this.areaTravelSeq.resolve(message.requestId, message.areaTravel);
        return;
      }

      case "EXPLAIN_RESULT": {
        this.explainSeq.resolve(message.requestId, message.explanation);
        this.homeSeq.resolve(message.requestId, message.explanation);
        return;
      }

      case "QUICK_TRIPS_RESULT": {
        this.quickTripsSeq.resolve(message.requestId, message.quickTrips);
        return;
      }

      case "RIDE_TIMING_RESULT": {
        this.finishRide(message.requestId, message.figures);
        return;
      }

      case "NEAREST_PLACES_RESULT": {
        this.placesSeq.resolve(message.requestId, message.places);
        return;
      }

      case "LAST_TRAINS_RESULT": {
        this.lastTrainsSeq.resolve(message.requestId, message.lastTrains);
        return;
      }

      case "COMMUTE_BY_TIME_RESULT": {
        this.byTimeSeq.resolve(message.requestId, message);
        return;
      }

      case "BACKUPS_RESULT": {
        this.backupsSeq.resolve(message.requestId, message);
        return;
      }

      case "CELLS_TO_LAT_LNG_RESULT": {
        registerHexCenters(message.h3Indexes, message.centers);
        const pending = this.cellsToLatLngPending.get(message.requestId);
        if (pending) {
          this.cellsToLatLngPending.delete(message.requestId);
          pending.resolve(message.centers);
        }
        return;
      }

      case "ERROR": {
        const err = new Error(message.message);
        const initEntry = this.initPending.get(message.requestId);
        if (initEntry) {
          this.initPending.delete(message.requestId);
          initEntry.reject(err);
          return;
        }
        const cellsEntry = this.cellsToLatLngPending.get(message.requestId);
        if (cellsEntry) {
          this.cellsToLatLngPending.delete(message.requestId);
          cellsEntry.reject(err);
          return;
        }
        if (this.isochroneSeq.reject(message.requestId, err)) {
          return;
        }
        this.areaTravelSeq.reject(message.requestId, err);
        this.explainSeq.reject(message.requestId, err);
        this.homeSeq.reject(message.requestId, err);
        this.quickTripsSeq.reject(message.requestId, err);
        this.placesSeq.reject(message.requestId, err);
        this.lastTrainsSeq.reject(message.requestId, err);
        this.finishRide(message.requestId);
        this.byTimeSeq.reject(message.requestId, err);
        this.backupsSeq.reject(message.requestId, err);
      }
    }
  }
}
