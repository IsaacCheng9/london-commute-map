// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import type {
  AccessMode,
  IsochroneResponse,
  WorkerRequest,
  WorkerResponse,
} from "../src/worker/types";
import type {
  RouterWorkerClient,
  WorkerPortLike,
} from "../src/worker/workerClient";

// Street-tile loading is outside the worker startup ordering invariants.
vi.mock("../src/map/streetTiles", () => ({ loadStreetTiles: vi.fn() }));

interface StartPageOptions {
  readonly accessMode?: AccessMode;
  readonly openingScreenOpen?: boolean;
}

const emptyIsochrone = (requestId: number): IsochroneResponse => ({
  requestId,
  mode: "p90",
  engineSource: "wasm",
  computeMs: 1,
  pinA: {
    label: "King's Cross",
    lat: 51.5308,
    lng: -0.1238,
    snappedStationId: "kx",
    snappedStationName: "King's Cross",
    snapWalkMins: 1,
  },
  pinB: null,
  cells: [],
});

/**
 * Start the page with a fake worker port and record the order of startup
 * requests, UI calls, and resolved isochrone results.
 */
async function startPage({
  accessMode,
  openingScreenOpen = false,
}: StartPageOptions = {}) {
  vi.resetModules();
  const { createStartUp } = await import("../src/app/startUp");
  const { RouterWorkerClient, SupersededRequestError } = await import(
    "../src/worker/workerClient"
  );
  const store = await import("../src/app/store");
  if (accessMode) store.setState({ accessMode });
  const events: string[] = [];
  const posted: WorkerRequest[] = [];
  const port = Object.assign(new EventTarget(), {
    postMessage: vi.fn((message: WorkerRequest) => {
      posted.push(message);
      events.push(`port:${message.type}`);
    }),
    terminate: vi.fn(),
  });
  const workerClient: RouterWorkerClient = new RouterWorkerClient(
    port as unknown as WorkerPortLike,
  );
  const nothing = new Proxy({}, { get: () => vi.fn() });
  let revision = 0;
  const needs = {
    bannerHost: document.createElement("div"),
    isOpeningScreenOpen: () => openingScreenOpen,
    leaveOpeningScreen: vi.fn(),
    hideSelected: vi.fn(),
    setState: (patch: Parameters<typeof store.setState>[0]) =>
      store.setState(patch),
    workerClient,
    mapController: {
      setOverlayMode: () => events.push("overlay"),
      setTransitLinesVisible: () => events.push("lines"),
      setTransitNetwork: () => events.push("network"),
    },
    areaFacts: nothing,
    statusPills: nothing,
    clearUnmatchedSelectedHex: vi.fn(),
    pruneUnmatchedComparedHexes: vi.fn(),
    refreshHome: vi.fn(),
    refreshControlPanel: () => events.push("panel"),
    refreshVisualLayers: vi.fn(),
    refreshTotals: vi.fn(),
    recomputeIsochrone: async (options?: { initial?: boolean }) => {
      const current = ++revision;
      const tag = options?.initial ? "map:initial" : "map";
      events.push(tag);
      try {
        const result = await workerClient.computeIsochrone({
          mode: "p90",
          trip: "morning",
          pinA: store.state.pinA,
          pinB: null,
          accessMode: store.state.accessMode,
          maxAccessMins: store.state.maxAccessMins,
          maxCutoffMins: 30,
        });
        if (current !== revision) {
          events.push(`stale:${tag}:${result.requestId}`);
          return;
        }
        events.push(`applied:${tag}:${result.requestId}`);
      } catch (error) {
        if (error instanceof SupersededRequestError) {
          events.push(`superseded:${tag}`);
          return;
        }
        throw error;
      }
    },
  };
  void createStartUp(needs as never).start();
  await vi.advanceTimersByTimeAsync(0);
  return {
    events,
    posted,
    store,
    send: (data: WorkerResponse) =>
      port.dispatchEvent(new MessageEvent("message", { data })),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

it("starts INIT before panel setup and pipelines the first isochrone behind it", async () => {
  const { events } = await startPage();
  // INIT runs before panel work so worker boot overlaps UI setup; the first
  // map pipelines behind INIT without waiting for INIT_READY.
  expect(events).toEqual([
    "port:INIT",
    "overlay",
    "lines",
    "panel",
    "map:initial",
    "port:COMPUTE_ISOCHRONE",
  ]);
});

it("reuses the pipelined first map once INIT_READY matches and refreshes the panel", async () => {
  const { events, send } = await startPage();
  send({ type: "INIT_READY", requestId: 1, engineSource: "wasm" });
  await vi.advanceTimersByTimeAsync(0);
  expect(events.filter((e) => e.startsWith("map"))).toEqual(["map:initial"]);
  expect(events).toContain("network");
  expect(events.filter((e) => e === "panel")).toHaveLength(2);
});

it("defers an early ISOCHRONE_RESULT until INIT_READY has been processed", async () => {
  const { events, send } = await startPage();
  // Deliver the pipelined result before the ack arrives.
  send({ type: "ISOCHRONE_RESULT", payload: emptyIsochrone(2) });
  await vi.advanceTimersByTimeAsync(0);
  expect(events).not.toContain("applied:map:initial:2");

  send({ type: "INIT_READY", requestId: 1, engineSource: "wasm" });
  await vi.advanceTimersByTimeAsync(0);
  expect(events.indexOf("network")).toBeLessThan(
    events.indexOf("applied:map:initial:2"),
  );
});

it("re-requests when INIT_READY chooseAccess coerces cycling to walking", async () => {
  const { events, posted, send } = await startPage({ accessMode: "cycle" });
  expect(
    posted.filter((m) => m.type === "COMPUTE_ISOCHRONE").map((m) => m.payload.accessMode),
  ).toEqual(["cycle"]);

  // Even if the stale pipelined cycle result beat INIT_READY, it must not apply.
  send({ type: "ISOCHRONE_RESULT", payload: emptyIsochrone(2) });
  send({
    type: "INIT_READY",
    requestId: 1,
    engineSource: "wasm",
    hasCycles: false,
  });
  await vi.advanceTimersByTimeAsync(0);

  const isoRequests = posted.filter((m) => m.type === "COMPUTE_ISOCHRONE");
  expect(isoRequests.map((m) => m.payload.accessMode)).toEqual(["cycle", "walk"]);
  expect(events).toContain("map");
  expect(events).not.toContain("applied:map:initial:2");
});

it("skips pipelining when driving is requested until INIT_READY confirms drives", async () => {
  const { events, send } = await startPage({ accessMode: "drive" });
  expect(events).not.toContain("map:initial");
  send({
    type: "INIT_READY",
    requestId: 1,
    engineSource: "wasm",
    hasDrives: true,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toContain("map");
  expect(events.filter((e) => e === "port:COMPUTE_ISOCHRONE")).toHaveLength(1);
});

it("skips pipelining while the first-visit opening screen is open", async () => {
  const { events, send } = await startPage({ openingScreenOpen: true });
  expect(events).not.toContain("map:initial");
  expect(events.filter((e) => e === "port:COMPUTE_ISOCHRONE")).toHaveLength(0);
  send({ type: "INIT_READY", requestId: 1, engineSource: "wasm" });
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toContain("map");
  expect(events.filter((e) => e === "port:COMPUTE_ISOCHRONE")).toHaveLength(1);
});

it("discards a pipelined result when INIT_READY reports a load failure", async () => {
  const { events, send } = await startPage();
  send({ type: "ISOCHRONE_RESULT", payload: emptyIsochrone(2) });
  send({
    type: "INIT_READY",
    requestId: 1,
    engineSource: "demo",
    failure: "data",
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toContain("superseded:map:initial");
  expect(events).not.toContain("applied:map:initial:2");
});

it("does not leak routingError, clear selectedHexId, or fail homeDetails on a startup worker error event", async () => {
  vi.resetModules();
  const { createMapTimes } = await import("../src/app/mapTimes");
  const { createStartUp } = await import("../src/app/startUp");
  const { RouterWorkerClient } = await import("../src/worker/workerClient");
  const store = await import("../src/app/store");
  store.setState({ selectedHexId: "89194ad2903ffff" });

  const port = Object.assign(new EventTarget(), {
    postMessage: vi.fn(),
    terminate: vi.fn(),
  });
  const workerClient = new RouterWorkerClient(
    port as unknown as WorkerPortLike,
  );
  const nothing = new Proxy({}, { get: () => vi.fn() });
  let startUp!: ReturnType<typeof createStartUp>;
  const mapTimes = createMapTimes({
    setState: (patch) => store.setState(patch),
    isRoutingReady: () => startUp.isRoutingReady(),
    workerClient,
    mapController: { setPins: vi.fn() },
    totals: {
      loadAreaTravel: vi.fn(),
      refreshTotals: vi.fn(async () => {}),
      refreshVisualLayers: vi.fn(),
    },
    areaDetails: {
      forgetPendingFocus: vi.fn(),
      hasCurrentDetails: () => false,
      hideOldDetails: vi.fn(),
      hideSelected: vi.fn(),
      prepareForNewTimes: vi.fn(),
      reopenSelected: () => false,
    },
    comparedAreas: {
      forgetDetails: vi.fn(),
      pauseExplaining: vi.fn(),
      pruneUnmatchedComparedHexes: vi.fn(),
      refreshComparedExplanations: vi.fn(async () => {}),
    },
    updateSearchContext: vi.fn(),
    forgetHomeRequest: vi.fn(),
    refreshHome: vi.fn(async () => {}),
    refreshControlPanel: vi.fn(),
  });
  startUp = createStartUp({
    bannerHost: document.createElement("div"),
    isOpeningScreenOpen: () => false,
    leaveOpeningScreen: vi.fn(),
    hideSelected: vi.fn(),
    setState: (patch) => store.setState(patch),
    workerClient,
    mapController: {
      setOverlayMode: vi.fn(),
      setTransitLinesVisible: vi.fn(),
      setTransitNetwork: vi.fn(),
    },
    areaFacts: nothing as never,
    statusPills: nothing as never,
    clearUnmatchedSelectedHex: vi.fn(),
    pruneUnmatchedComparedHexes: vi.fn(),
    refreshHome: vi.fn(async () => {}),
    refreshControlPanel: vi.fn(),
    refreshVisualLayers: vi.fn(),
    refreshTotals: vi.fn(async () => {}),
    recomputeIsochrone: (options) => mapTimes.recomputeIsochrone(options),
  });

  const startupDone = startUp.start();
  await vi.advanceTimersByTimeAsync(0);
  port.dispatchEvent(
    new ErrorEvent("error", { message: "Worker script crashed" }),
  );
  await startupDone;
  await vi.advanceTimersByTimeAsync(0);

  expect(store.state.loadFailure).toBe("data");
  expect(store.state.loading).toBe(false);
  expect(store.state.routingError).toBeUndefined();
  expect(store.state.selectedHexId).toBe("89194ad2903ffff");
  expect(store.state.homeDetails).toBeUndefined();
});
