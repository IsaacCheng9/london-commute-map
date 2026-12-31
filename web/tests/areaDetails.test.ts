// @vitest-environment jsdom
import { cellToLatLng } from "h3-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AreaDetailsNeeds } from "../src/app/areaDetails";
import type { SavedFlatsNeeds } from "../src/app/savedFlats";
import { FLATS_STORAGE_KEY, createFlat, type Flat } from "../src/state/flats";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import type { HexExplanation } from "../src/worker/types";

const engine = new LondonDemoEngine();
const hexA = engine.getStationHex("clapham_junction")!;
const hexB = engine.getStationHex("stratford")!;

const comparedAreas = {
  getComparedHexIds: () => [],
  getCurrentDetails: () => undefined,
  pauseExplaining: () => {},
  refreshComparedExplanations: async () => {},
  refreshComparisonPanel: () => {},
};

/** Build a saved flat in the middle of an area. */
function flatIn(h3Index: string, rentGbp: number): Flat {
  const [lat, lng] = cellToLatLng(h3Index);
  return {
    ...createFlat({ lat, lng, label: "Flat" }, 1),
    id: h3Index,
    rentGbp,
  };
}

/** Open the area details on the demo's map, answering for the worker. */
async function open() {
  vi.resetModules();
  const { createAreaDetails } = await import("../src/app/areaDetails");
  const { createSavedFlats } = await import("../src/app/savedFlats");
  const store = await import("../src/app/store");
  const { mode, trip, pinA } = store.state;
  const pin = engine.resolvePin(pinA);
  const { cells } = engine.computeIsochrone({
    requestId: 1,
    mode,
    trip,
    pinA,
    pinB: null,
    maxCutoffMins: 90,
  });
  store.setState({ cells, resolvedPinA: pin, loading: false });

  const card = document.createElement("aside");
  const times = {
    revision: 1,
    isCurrent: () => true,
    isRecomputing: () => true,
  };
  let answer: () => void = () => {};
  const explainHex = (request: { h3Index: string }) =>
    new Promise<HexExplanation>((resolve) => {
      const { h3Index } = request;
      answer = () =>
        resolve(engine.explainHex(h3Index, store.state.mode, trip, pinA, null));
    });
  // Accept any call to the parts that these tests leave out.
  const noop = new Proxy({}, { get: () => () => undefined });
  const flats = createSavedFlats({
    setState: store.setState,
    showFlatsInDetails: () => details.updateDetails("flats"),
    countCompared: () => 0,
    refreshControlPanel: () => {},
    refreshComparedExplanations: async () => {},
  } as unknown as SavedFlatsNeeds);
  const details = createAreaDetails({
    inspectorEl: card,
    shortlistEl: document.body,
    comparisonEl: document.body,
    setState: store.setState,
    times,
    workerClient: { explainHex },
    savedFlats: flats,
    comparedAreas,
    mapController: noop,
    areaFacts: noop,
    phoneBar: noop,
    getLineStatuses: () => undefined,
    refreshControlPanel: () => {},
    refreshShortlistPanel: () => {},
    refreshMobileChrome: () => {},
  } as unknown as AreaDetailsNeeds);
  return {
    card,
    details,
    store,
    /** Choose an area, but leave its details on their way. */
    choose: (h3Index: string) => void details.selectHex(h3Index),
    async arrive() {
      answer();
      await vi.advanceTimersByTimeAsync(0);
    },
    /** Store flats as another tab would. */
    fromOtherTab(...next: Flat[]) {
      localStorage.setItem(FLATS_STORAGE_KEY, JSON.stringify({ flats: next }));
      flats.readAgain();
    },
    rents: () => details.getView()?.flatsHere.flats.map((f) => f.rentGbp),
  };
}

describe("what the area details say they show", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("follows the area's saved flats, even from another tab", async () => {
    const { card, choose, arrive, fromOtherTab, rents, details } = await open();
    fromOtherTab(flatIn(hexA, 1650), flatIn(hexB, 1200));
    choose(hexA);
    await arrive();
    expect(rents()).toEqual([1650]);
    expect(details.getView()!.flatsHere.full).toBe(false);

    fromOtherTab(flatIn(hexA, 1700));
    expect(rents()).toEqual([1700]);
    expect(card.textContent).toContain("\u00a31,700/mo");

    // The old area is still on screen, so its flats still count.
    choose(hexB);
    fromOtherTab(flatIn(hexA, 1800), flatIn(hexB, 1200));
    expect(rents()).toEqual([1800]);
    expect(card.textContent).toContain("\u00a31,800/mo");
  });

  it("keeps the last area until the next one is drawn", async () => {
    const { choose, arrive, details } = await open();
    choose(hexA);
    await arrive();
    const first = details.getView();
    expect(first!.details.h3Index).toBe(hexA);
    choose(hexB);
    expect(details.getView()).toBe(first);
    await vi.advanceTimersByTimeAsync(60);
    expect(details.getView()!.details).toMatchObject({
      h3Index: hexB,
      loading: true,
    });
    await arrive();
    expect(details.getView()!.details.h3Index).toBe(hexB);
    expect(details.getView()!.details.loading).toBeUndefined();
  });

  it("keeps old details up while new times are worked out", async () => {
    const { card, choose, arrive, fromOtherTab, details, store } = await open();
    fromOtherTab(flatIn(hexA, 1650));
    choose(hexA);
    await arrive();
    const before = details.getView()!;
    const flatButton = card.querySelector(".flats-here :last-child");
    store.setState({ mode: "p50" });
    details.updateDetails("mode");
    details.prepareForNewTimes({ silent: true });
    store.setState({ explanation: null });
    // Only the pressed time changes until the new details arrive.
    expect(details.getView()).toEqual({ ...before, chosenMode: "p50" });
    expect(details.isOpen()).toBe(true);
    details.reopenSelected();
    await arrive();
    expect(details.getView()!.mode).toBe("p50");
    expect(card.querySelector(".flats-here :last-child")).toBe(flatButton);
  });

  it("shows nothing once new times hide an area making way", async () => {
    const { card, choose, arrive, details } = await open();
    choose(hexA);
    await arrive();
    choose(hexB);
    details.prepareForNewTimes({ silent: true });
    expect(card.hidden).toBe(true);
    expect(details.getView()).toBeNull();
  });

  it("shows nothing while the card is hidden", async () => {
    const { card, choose, arrive, fromOtherTab, details } = await open();
    expect(details.getView()).toBeNull();
    expect(details.focusCard()).toBe(false);
    choose(hexA);
    await arrive();
    document.body.append(card);
    expect(details.focusCard()).toBe(true);
    expect(document.activeElement!.className).toContain("card__compare");
    details.closeInspector();
    fromOtherTab(flatIn(hexA, 1650));
    expect(card.hidden).toBe(true);
    expect(details.getView()).toBeNull();
    expect(details.isOpen()).toBe(false);
  });
});
