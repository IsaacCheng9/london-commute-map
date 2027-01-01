// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import type { WorkerResponse } from "../src/worker/types";
import type { WorkerPortLike } from "../src/worker/workerClient";

type Load = (
  request: { url: string; type: string },
  controller: AbortController,
) => Promise<unknown>;

const fetched = vi.fn(async ({ url }: { url: string }) => ({ data: url }));
let load: Load;
vi.mock("maplibre-gl", () => ({
  default: { addProtocol: (_: string, given: Load) => (load = given) },
}));
vi.mock("pmtiles", () => ({
  Protocol: class {
    tile = fetched;
  },
}));

const ARCHIVE = "https://tiles.example.test/london.pmtiles";
const TILE = `pmtiles://${ARCHIVE}/10/511/340`;

function ask(controller = new AbortController()) {
  return load({ url: TILE, type: "arrayBuffer" }, controller);
}

/** Wait for everything that needs no more time or messages. */
const settle = () => vi.advanceTimersByTimeAsync(0);

/** Load the list of tiles, which shows how fast the connection is. */
async function loadList(duration?: number) {
  vi.spyOn(performance, "getEntriesByName").mockImplementation((name) =>
    name === ARCHIVE && duration !== undefined
      ? [{ duration } as PerformanceEntry]
      : [],
  );
  await load({ url: `pmtiles://${ARCHIVE}`, type: "json" }, new AbortController());
  fetched.mockClear();
}

/** Start the page's loading, with a stand-in for the worker. */
async function start() {
  const { createStartUp } = await import("../src/app/startUp");
  const { RouterWorkerClient } = await import("../src/worker/workerClient");
  const port = Object.assign(new EventTarget(), {
    postMessage: vi.fn(),
    terminate: vi.fn(),
  });
  const nothing = new Proxy({}, { get: () => vi.fn() });
  const needs = {
    bannerHost: document.createElement("div"),
    leaveOpeningScreen: vi.fn(),
    hideSelected: vi.fn(),
    setState: vi.fn(),
    workerClient: new RouterWorkerClient(port as unknown as WorkerPortLike),
    mapController: nothing,
    areaFacts: nothing,
    statusPills: nothing,
    clearUnmatchedSelectedHex: vi.fn(),
    pruneUnmatchedComparedHexes: vi.fn(),
    refreshHome: vi.fn(),
    refreshControlPanel: vi.fn(),
    refreshVisualLayers: vi.fn(),
    refreshTotals: vi.fn(),
    // Leave the first map unfinished, as the streets don't wait for it.
    recomputeIsochrone: () => new Promise(() => {}),
  };
  void createStartUp(needs as never).start();
  await settle();
  return {
    send: (data: WorkerResponse) =>
      port.dispatchEvent(new MessageEvent("message", { data })),
    fail: () => port.dispatchEvent(new Event("error")),
  };
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  fetched.mockClear();
  // Each page starts with its street map waiting.
  (await import("../src/map/style")).registerPmtilesProtocol();
});

it("fetches the street map after the first map's data on a slow connection", async () => {
  const worker = await start();
  await loadList(500);
  const tile = ask();
  await settle();
  expect(fetched).not.toHaveBeenCalled();

  worker.send({ type: "INIT_READY", requestId: 1, engineSource: "wasm" });
  await expect(tile).resolves.toEqual({ data: TILE });
  // Later tiles never wait.
  await expect(ask()).resolves.toEqual({ data: TILE });
});

it("fetches the street map at once on a fast connection", async () => {
  await start();
  await loadList(499);
  await expect(ask()).resolves.toEqual({ data: TILE });
});

it("waits when the browser didn't time the connection", async () => {
  await start();
  await loadList();
  void ask();
  await settle();
  expect(fetched).not.toHaveBeenCalled();
});

it("shows the streets when the worker fails", async () => {
  const worker = await start();
  const tile = ask();
  worker.fail();
  await expect(tile).resolves.toEqual({ data: TILE });
});

it("stops waiting after ten seconds, wherever the map has moved to", async () => {
  await start();
  const left = new AbortController();
  const old = ask(left);
  old.catch(() => {});
  await vi.advanceTimersByTimeAsync(5_000);
  left.abort();
  const shown = ask();
  await vi.advanceTimersByTimeAsync(4_999);
  expect(fetched).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await expect(shown).resolves.toEqual({ data: TILE });
  await expect(old).rejects.toThrow();
  expect(fetched).toHaveBeenCalledOnce();
});
