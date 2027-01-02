// @vitest-environment jsdom
import { cellToLatLng } from "h3-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AreaDetailsNeeds, AreaDetailsView } from "../src/app/areaDetails";
import type { SavedFlatsNeeds } from "../src/app/savedFlats";
import {
  FLATS_STORAGE_KEY,
  MAX_FLATS,
  createFlat,
  type Flat,
} from "../src/state/flats";
import type { SimilarArea, SimilarAreas } from "../src/map/similarAreas";
import type { LineLiveStatus } from "../src/ui/tflStatus";
import { LondonDemoEngine } from "../src/worker/demoEngine";
import type { RidesRequest } from "../src/worker/rideTiming";
import type {
  CommuteByTime,
  HexExplanation,
  RouteLeg,
} from "../src/worker/types";
import { COMMUTE_TIME_OPTIONS } from "../src/worker/types";

const engine = new LondonDemoEngine();
const hexA = engine.getStationHex("clapham_junction")!;
const hexB = engine.getStationHex("stratford")!;

/** What arrives on its own, after the details. */
type Facts = {
  -readonly [K in "places" | "lastTrain" | "lineStatuses" | "people" | "backups"]?: AreaDetailsView[K];
};

/** What the map says about the limits, which each test can change. */
type Totals = {
  allowedAreas: ReadonlySet<string> | null;
  areaTotals: ReadonlyMap<string, number> | null;
  awaitsExtras: () => boolean;
  areasPending: () => boolean;
  findTotals: () => ReturnType<AreaDetailsNeeds["totals"]["findTotals"]>;
  refreshTotals: () => Promise<void>;
};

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

/** Ask about one ride, whose board stop tells the areas apart. */
const rides = (board: number): RidesRequest => ({
  numStops: 3,
  rides: [
    {
      args: [
        board,
        9,
        0,
        0,
        0,
        0,
        new Uint16Array(),
        new Uint8Array(),
        0,
        0,
        0,
      ],
    },
  ],
});

/**
 * Draw a second card from the view alone, in modules that have never seen the
 * area, so that it cannot find anything out for itself.
 */
async function redraw(view: AreaDetailsView): Promise<HTMLElement> {
  vi.resetModules();
  const { createAreaPanel } = await import("../src/ui/areaDetails/panel");
  const noop = () => {};
  const root = document.createElement("aside");
  document.body.append(root);
  const actions = {
    onClose: noop,
    onExpandChange: noop,
    onToggleCompare: noop,
    onShare: async () => "idle" as const,
    onModeChange: noop,
    onSetHome: noop,
    onEditHome: noop,
    onSchoolChange: noop,
    onTravelChange: noop,
    onAddFlat: noop,
    onEditFlat: noop,
    onOpenArea: noop,
    onStep: noop,
  };
  createAreaPanel(root, actions).draw(view);
  // Let the download of how busy trains are finish.
  await vi.advanceTimersByTimeAsync(0);
  root.remove();
  return root;
}

/** Open the area details on the demo's map, answering for the worker. */
async function open(
  extra: Partial<HexExplanation> = {},
  /** The chart each question about times at other hours should bring back. */
  charts: (
    h3Index: string,
    ask: number,
  ) => Promise<CommuteByTime | null> = async () => null,
) {
  vi.resetModules();
  const { setRideSource } = await import("../src/ui/trainFrequency");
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
  /** Which areas the worker was asked to explain, and to chart, in order. */
  const explainAsks: string[] = [];
  const chartAsks: string[] = [];
  const explainHex = (request: { h3Index: string }) =>
    new Promise<HexExplanation>((resolve) => {
      const { h3Index } = request;
      explainAsks.push(h3Index);
      answer = () =>
        resolve({
          ...engine.explainHex(h3Index, store.state.mode, trip, pinA, null),
          ridesRequest: rides(h3Index === hexA ? 1 : 2),
          ...extra,
        });
    });
  const trains: ((figures: number[]) => void)[] = [];
  setRideSource(() => new Promise((resolve) => trains.push(resolve)));
  const facts: Facts = {};
  const totals: Totals = {
    allowedAreas: null,
    areaTotals: null,
    awaitsExtras: () => false,
    areasPending: () => false,
    findTotals: async () => null,
    refreshTotals: async () => {},
  };
  const flyTo = vi.fn();
  // Accept any call to the parts that these tests leave out.
  const noop = new Proxy({}, { get: () => () => undefined });
  const flats = createSavedFlats({
    setState: store.setState,
    showFlatsInDetails: () => details.updateDetails("flats"),
    countCompared: () => 0,
    getSearchedPlace: () => null,
    refreshControlPanel: () => {},
    refreshComparedExplanations: async () => {},
  } as unknown as SavedFlatsNeeds);
  const details = createAreaDetails({
    inspectorEl: card,
    shortlistEl: document.body,
    comparisonEl: document.body,
    setState: store.setState,
    times,
    workerClient: {
      explainHex,
      commuteByTime: async (h3Index: string) => {
        chartAsks.push(h3Index);
        return charts(h3Index, chartAsks.length);
      },
    },
    savedFlats: flats,
    totals,
    flyTo,
    comparedAreas,
    mapController: noop,
    areaFacts: {
      getPlaces: () => facts.places,
      getLastTrain: () => facts.lastTrain,
      getPeople: () => facts.people,
      getBackups: () => facts.backups,
      loadNearestPlaces: async () => {},
    },
    phoneBar: noop,
    getSteps: () => undefined,
    onStep: noop,
    getLineStatuses: () => facts.lineStatuses,
    refreshControlPanel: () => {},
    refreshShortlistPanel: () => {},
    refreshMobileChrome: () => {},
  } as unknown as AreaDetailsNeeds);
  document.body.replaceChildren(card);
  return {
    card,
    details,
    store,
    facts,
    totals,
    flyTo,
    times,
    explainAsks,
    chartAsks,
    /** Questions about trains, to answer in turn. */
    trains,
    trainLine: () => card.querySelector(".fold__frequency")?.textContent,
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

const halfHourly = [27, 2, 30, 30];
const tube: RouteLeg = {
  routeName: "Victoria Line",
  mode: "tube",
  fromStop: "Brixton",
  toStop: "Victoria",
  durationMins: 7,
  cancelRatePct: 0,
  p90DelayMins: 0,
};
const severe: LineLiveStatus = {
  lineName: "Victoria",
  mode: "tube",
  color: "#0098d4",
  severity: "severe",
  severityCode: 6,
  statusDescription: "Severe Delays",
};
const tripTimes = { scheduledMins: 20, p50Mins: 22, p90Mins: 30 };

/** A chart whose bars line up with the times on offer for the morning trip. */
const chartAt = (mins: number): CommuteByTime => ({
  times: COMMUTE_TIME_OPTIONS.morning.map((time) =>
    time === 540 ? mins : mins + 5,
  ),
  edgeMins: 1200,
});

describe("what the area details say they show", () => {
  beforeEach(() => {
    localStorage.clear();
    // The settings of one test would start the next.
    history.replaceState(null, "", "/");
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

  it("includes who lives there, once that is known", async () => {
    const { choose, arrive, details, facts } = await open();
    choose(hexA);
    await arrive();
    expect(details.getView()!.people).toBeUndefined();
    facts.people = { twenties: { value: 31, moreThanPct: 80 } };
    details.updateDetails("people");
    expect(details.getView()!.people).toBe(facts.people);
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

  it("waits for a finger to lift before it shows what has arrived", async () => {
    const { card, choose, arrive, details } = await open();
    choose(hexA);
    await vi.advanceTimersByTimeAsync(60);
    const handle = card.querySelector(".inspector-card__handle")!;
    const header = card.querySelector(".inspector-card__header")!;
    const press = (target: EventTarget, type: string, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientY, button: 0 });
      target.dispatchEvent(Object.assign(event, { pointerId: 1, isPrimary: true }));
    };
    press(handle, "pointerdown", 300);
    press(window, "pointermove", 320);
    expect(card.classList.contains("is-dragging")).toBe(true);
    await arrive();
    expect(details.getView()!.details.loading).toBe(true);
    expect(card.getAttribute("aria-busy")).toBe("true");
    press(window, "pointerup", 320);
    expect(details.getView()!.details.loading).toBeUndefined();
    expect(card.getAttribute("aria-busy")).toBe("false");
    // Drawing the figures must leave what the finger was on where it was.
    expect(card.firstElementChild).toBe(handle);
    expect(handle.nextElementSibling).toBe(header);

    details.hideCard();
    expect([...card.children]).toEqual([handle]);
    choose(hexB);
    await arrive();
    expect(card.firstElementChild).toBe(handle);
    expect(card.querySelectorAll(".inspector-card__handle")).toHaveLength(1);
  });

  it("drops a drag when the card closes under the finger", async () => {
    const { card, choose, arrive, details } = await open();
    choose(hexA);
    await arrive();
    const press = (target: EventTarget, type: string, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientY, button: 0 });
      target.dispatchEvent(Object.assign(event, { pointerId: 1, isPrimary: true }));
    };
    press(card.querySelector(".inspector-card__handle")!, "pointerdown", 300);
    press(window, "pointermove", 320);
    expect(card.style.transform).toBe("translateY(20px)");
    details.hideCard();
    // Moving the finger on must not slide the closed card either.
    press(window, "pointermove", 340);
    expect(card.classList.contains("is-dragging")).toBe(false);
    expect(card.style.transform).toBe("");
  });

  it("closes on a drawing error, and draws the next area in full", async () => {
    let isBroken = false;
    vi.doMock("../src/ui/explain", async (load) => {
      const real = await load<typeof import("../src/ui/explain")>();
      const Explain: typeof real.Explain = (props) => {
        if (isBroken) throw new Error("Broken");
        return real.Explain(props);
      };
      return { ...real, Explain };
    });
    const report = vi.fn();
    vi.stubGlobal("reportError", report);
    try {
      const { card, choose, arrive, details, store } = await open();
      const handle = card.querySelector(".inspector-card__handle")!;
      const expectDrawn = () => {
        expect(card.hidden).toBe(false);
        expect(card.querySelector(".inspector-card__title")).not.toBeNull();
        expect(card.firstElementChild).toBe(handle);
      };
      choose(hexA);
      await arrive();
      isBroken = true;
      choose(hexB);
      await arrive();
      expect(store.state.selectedHexId).toBeNull();
      expect(store.state.routingError).toBe("Broken");
      expect(card.hidden).toBe(true);
      expect(report).not.toHaveBeenCalled();

      isBroken = false;
      choose(hexB);
      await arrive();
      expectDrawn();

      // Nothing waits for an error between draws, so leave it to the browser.
      isBroken = true;
      const cost = card.querySelector<HTMLDetailsElement>('[data-section="cost"]')!;
      cost.open = !cost.open;
      cost.dispatchEvent(new Event("toggle"));
      await vi.advanceTimersByTimeAsync(0);
      expect(report).toHaveBeenCalledWith(new Error("Broken"));
      isBroken = false;
      details.updateDetails("limits");
      details.refreshOpenInspector();
      expectDrawn();
    } finally {
      vi.doUnmock("../src/ui/explain");
      vi.unstubAllGlobals();
    }
  });

  it("offers no more flats to save once the map is full", async () => {
    const { card, choose, arrive, fromOtherTab } = await open();
    const flats = Array.from({ length: MAX_FLATS }, (_, index) => ({
      ...flatIn(hexB, 1200),
      id: String(index),
    }));
    const save = () => card.querySelector<HTMLButtonElement>(".flats-here button")!;
    fromOtherTab(...flats.slice(1));
    choose(hexA);
    await arrive();
    expect([save().disabled, save().title]).toEqual([false, ""]);
    fromOtherTab(...flats);
    expect(save().disabled).toBe(true);
    expect(save().title).toContain("50 flats are saved");
  });

  it("names a new flat after its area, but not before that has its name", async () => {
    const { card, choose, arrive } = await open();
    const { setPlaceFinder } = await import("../src/ui/areaName");
    // jsdom can't open dialogs.
    HTMLDialogElement.prototype.showModal = () => {};
    choose(hexA);
    await arrive();
    const nameNewFlat = () => {
      card.querySelector<HTMLElement>(".flats-here button")!.click();
      const dialog = document.querySelector(".flat-dialog")!;
      const { value } = dialog.querySelector<HTMLInputElement>('[name="name"]')!;
      dialog.remove();
      return value;
    };
    setPlaceFinder("loading");
    expect(nameNewFlat()).toBe("Flat");
    setPlaceFinder(() => "Essex");
    expect(nameNewFlat()).toBe("Essex");
  });

  it("says what each time assumes", async () => {
    const { card, choose, arrive } = await open();
    choose(hexA);
    await arrive();
    const labels = card.querySelectorAll<HTMLElement>(".horizon-stat__label");
    expect([...labels].map((label) => label.dataset.hint)).toEqual([
      "no delays",
      "P50",
      "P90",
    ]);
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

  it("says how often trains run, once it is known", async () => {
    const { choose, arrive, details, trains, trainLine } = await open();
    choose(hexA);
    await arrive();
    expect(trains).toHaveLength(1);
    expect(details.getView()!.trainFrequency).toBeUndefined();
    expect(trainLine()).toBe("\u2026");
    trains[0]!(halfHourly);
    await vi.advanceTimersByTimeAsync(0);
    expect(details.getView()!.trainFrequency).toMatchObject({
      gapsMins: [30, 30],
      minsLost: 27,
    });
    expect(trainLine()).toContain("Every 30 min");
  });

  it("says when nobody knows how often trains run", async () => {
    const { choose, arrive, details, trains, trainLine } = await open();
    choose(hexA);
    await arrive();
    trains[0]!([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(details.getView()!.trainFrequency).toBeNull();
    expect(trainLine()).toBeUndefined();
  });

  it("drops a late answer about trains for another area", async () => {
    const { choose, arrive, details, trains } = await open();
    choose(hexA);
    await arrive();
    choose(hexB);
    await arrive();
    trains[0]!(halfHourly);
    await vi.advanceTimersByTimeAsync(0);
    expect(details.getView()!.details.h3Index).toBe(hexB);
    expect(details.getView()!.trainFrequency).toBeUndefined();
    details.closeInspector();
    trains[1]!(halfHourly);
    await vi.advanceTimersByTimeAsync(0);
    expect(details.getView()).toBeNull();
  });

  it("shows the next area's own flats", async () => {
    const { choose, arrive, fromOtherTab, rents } = await open();
    fromOtherTab(flatIn(hexA, 1650), flatIn(hexB, 1200));
    choose(hexA);
    await arrive();
    choose(hexB);
    await arrive();
    expect(rents()).toEqual([1200]);
  });

  it("follows a renamed quick trip", async () => {
    const place = { lat: 51.5, lng: -0.1, label: "Gym" };
    const { card, choose, arrive, details, store } = await open({
      quickTrips: { presets: [], places: [{ ...place, times: tripTimes }] },
    });
    store.setState({ quickTripPlaces: [place] });
    choose(hexA);
    await arrive();
    store.setState({ quickTripPlaces: [{ ...place, label: "Climbing" }] });
    details.updateDetails("quickTrips");
    expect(card.textContent).toContain("Climbing");
    expect(details.getView()!.details.quickTrips!.places![0]!.label).toBe(
      "Climbing",
    );
  });

  it("focuses Close when no more areas can be compared", async () => {
    const { choose, arrive, details, store } = await open();
    store.setState({ comparedHexIds: ["1", "2", "3", "4", "5"] });
    choose(hexA);
    await arrive();
    expect(details.focusCard()).toBe(true);
    expect(document.activeElement!.className).toBe("inspector-card__close");
  });

  it("says an area is outside other limits only while it is", async () => {
    const { card, choose, arrive, details, store, totals } = await open();
    const { setState } = store;
    const limits = () =>
      (
        card.querySelector(".area-answer__limits") ??
        card.querySelector(".verdict-badge .sr-only")
      )?.textContent;
    const check = (patch: Parameters<typeof setState>[0] = {}) => {
      setState(patch);
      details.updateDetails("limits");
      return limits();
    };
    const within = "Within your 90 min limit on a typical day.";
    const outside = "Outside your other limits.";
    setState({ mode: "p50", maxCutoffMins: 90 });
    choose(hexA);
    // Nothing is within a limit before the details arrive.
    await vi.advanceTimersByTimeAsync(60);
    expect(details.getView()!.details.loading).toBe(true);
    expect(limits()).toBeUndefined();
    await arrive();
    expect(limits()).toBe(within);

    const { crimeRatePer1k } = store.state.cells.find((c) => c.h3Index === hexA)!;
    expect(crimeRatePer1k).toBeGreaterThan(1);
    // The map is empty until the crime file loads.
    totals.awaitsExtras = () => true;
    expect(check({ hasCrime: false, maxCrimePer1k: 1 })).toBeUndefined();
    expect(check({ hasCrime: true })).toBeUndefined();
    totals.awaitsExtras = () => false;
    expect(check()).toBe(outside);
    // Without crime data, the map leaves this limit out.
    expect(check({ hasCrime: false })).toBe(within);
    expect(check({ hasCrime: true, maxCrimePer1k: 9999 })).toBe(within);

    // Every area is allowed until the total costs are worked out.
    totals.areasPending = () => true;
    expect(check()).toBeUndefined();
    totals.areasPending = () => false;
    totals.allowedAreas = new Set([hexB]);
    expect(check()).toBe(outside);
    totals.allowedAreas = new Set([hexA]);
    expect(check()).toBe(within);
    expect(check({ cells: [], maxCrimePer1k: 1 })).toBe(within);
  });

  it("leaves the card alone when no limit has changed", async () => {
    const { choose, arrive, details, store, totals } = await open();
    choose(hexA);
    await arrive();
    const before = details.getView();
    details.updateDetails("limits");
    expect(details.getView()).toBe(before);
    store.setState({ maxCutoffMins: 35 });
    details.updateDetails("limits");
    expect(details.getView()).not.toBe(before);

    // Toggling total-budget mode or arriving areaTotals updates the open card
    // even when numeric limits stay uncapped.
    store.setState({ isTotalBudget: true });
    details.updateDetails("limits");
    expect(details.getView()!.isTotalBudget).toBe(true);
    const mapTotals = new Map([[hexA, 2100]]);
    totals.areaTotals = mapTotals;
    details.updateDetails("limits");
    expect(details.getView()!.areaTotals).toBe(mapTotals);
  });

  /** Fill in what similar areas need and the demo leaves out. */
  function addFigures({ state, setState }: Awaited<ReturnType<typeof open>>["store"]) {
    const figures = engine.getAreaFigures();
    const noiseDb = new Uint8Array(figures.h3Indexes.length).fill(50);
    setState({
      areaFigures: { ...figures, noiseDb },
      hasCrime: true,
      cells: state.cells.map((cell) => ({
        ...cell,
        nearestStationId: cell.bestStationId,
        nearestStationName: cell.bestStationName,
      })),
    });
  }

  it("finds similar areas once the card has been left alone", async () => {
    const { card, choose, arrive, details, store, facts, totals, flyTo } =
      await open();
    const findTotals = vi.spyOn(totals, "findTotals");
    const line = () =>
      card.querySelector('[data-section="similar"] .fold__line')?.textContent;
    const wait = () => vi.advanceTimersByTimeAsync(250);
    store.setState({ engineSource: "wasm" });
    choose(hexA);
    await arrive();
    await wait();
    // The figures it compares can arrive after the first area opens.
    expect([line(), findTotals.mock.calls.length]).toEqual(["Loading\u2026", 0]);
    addFigures(store);
    details.updateDetails("limits");
    await wait();
    // Finding prices would hold up the area's own figures, so those go first.
    expect(findTotals).not.toHaveBeenCalled();
    // Nor can it keep to limits that are still being worked out.
    facts.backups = null;
    totals.areasPending = () => true;
    details.updateDetails("backups");
    await wait();
    expect(findTotals).not.toHaveBeenCalled();
    totals.areasPending = () => false;
    store.setState({ busTimes: "adding" });
    details.updateDetails("limits");
    await wait();
    expect(findTotals).not.toHaveBeenCalled();
    const { setPlaceFinder } = await import("../src/ui/areaName");
    setPlaceFinder(() => "Essex");
    store.setState({ busTimes: undefined });
    details.updateDetails("limits");
    await wait();
    expect(line()).toMatch(/^\u00a3\d+\/mo less rent near Essex$/);
    expect(card.querySelector(".shortlist-row__station")!.textContent).toMatch(
      /^Essex near ./,
    );

    // Nothing is worked out again for the same settings, or while dragging.
    details.refreshOpenInspector();
    await wait();
    expect(findTotals).toHaveBeenCalledTimes(1);
    for (const maxCutoffMins of [50, 40, 1]) {
      store.setState({ maxCutoffMins });
      details.updateDetails("limits");
    }
    expect(line()).toMatch(/less rent/);
    await wait();
    expect(findTotals).toHaveBeenCalledTimes(2);
    expect(line()).toMatch(/^Nowhere similar/);

    store.setState({ maxCutoffMins: 60 });
    details.updateDetails("limits");
    await wait();
    const button = card.querySelector<HTMLElement>(".shortlist-row")!;
    const { h3Index } = (details.getView()!.similar as SimilarAreas).areas[0]!;
    const body = card.querySelector(".inspector-card__body")!;
    body.scrollTop = 300;
    button.focus();
    button.click();
    expect(body.scrollTop).toBe(0);
    expect(store.state.selectedHexId).toBe(h3Index);
    expect(flyTo).toHaveBeenCalledOnce();
    expect(document.activeElement!.className).toBe("inspector-card__close");
    await arrive();
    expect(line()).toBe("Loading\u2026");

    // The demo makes up no noise, and real data can lack a file.
    for (const without of [
      { hasCrime: false },
      { hasCrime: true, areaFigures: null },
      { ...store.state, engineSource: "demo" as const },
    ]) {
      store.setState(without);
      details.refreshOpenInspector();
      expect(line()).toBeUndefined();
    }
  });

  it("opens a similar area while new times hide the card", async () => {
    const { card, choose, arrive, details, store, facts, times } =
      await open();
    store.setState({ engineSource: "wasm" });
    facts.backups = null;
    addFigures(store);
    choose(hexA);
    await arrive();
    await vi.advanceTimersByTimeAsync(250);
    const button = card.querySelector<HTMLElement>(".shortlist-row")!;
    times.isCurrent = () => false;
    button.click();
    expect(card.hidden).toBe(true);
    expect(store.state.selectedHexId).not.toBe(hexA);

    // Keep a keyboard user's place once the new times arrive.
    times.isCurrent = () => true;
    details.reopenSelected();
    await arrive();
    expect(card.hidden).toBe(false);
    expect(document.activeElement!.className).toBe("inspector-card__close");
  });

  it("says how each similar area differs, and what it may save", async () => {
    const { choose, arrive, details } = await open();
    choose(hexA);
    await arrive();
    const view = details.getView()!;
    const same = {
      ...{ h3Index: hexB, stationName: "Hackney Central" },
      ...{ savingGbp: 200, rentSavingGbp: 180, extraMins: 2 },
      ...{ hasMoreGreen: false, hasLessNoise: false },
    };
    const read = async (changes: Partial<SimilarArea>, usesTotals = true) => {
      const areas = [{ ...same, ...changes }];
      const root = await redraw({ ...view, similar: { usesTotals, areas } });
      const texts = (selector: string) =>
        [...root.querySelectorAll(selector)].map((el) => el.textContent);
      return [
        ...texts(".shortlist-row__match"),
        ...texts(".shortlist-row__saving, .shortlist-row__rent-saving"),
      ];
    };
    const alike = "Similar commute, green space and noise";
    expect(await read({})).toEqual([alike, "\u00a3200/mo less"]);
    expect(await read({}, false)).toEqual([alike, "\u00a3200/mo less rent"]);
    expect(
      await read({ extraMins: -6, hasMoreGreen: true, upTo: "here" }),
    ).toEqual([
      "6 min quicker \u00b7 more green space \u00b7 similar noise",
      "Up to \u00a3200/mo less",
    ]);
    expect(
      await read({ extraMins: 4, hasLessNoise: true, upTo: "there" }),
    ).toEqual([
      "4 min slower \u00b7 less noise \u00b7 similar green space",
      "At least \u00a3200/mo less",
    ]);
    // Fares can make the rent alone save much more or less.
    for (const [rentSavingGbp, text] of [
      [300, "rent \u00a3300 less"],
      [20, "similar rent"],
      [-90, "rent \u00a390 more"],
    ] as const) {
      expect((await read({ rentSavingGbp })).at(-1)).toBe(text);
    }
  });

  it("drops similar areas for settings that changed meanwhile", async () => {
    const { choose, arrive, details, store, facts, totals } = await open();
    store.setState({ engineSource: "wasm" });
    facts.backups = null;
    addFigures(store);
    let answer: () => void = () => {};
    totals.findTotals = () =>
      new Promise((resolve) => (answer = () => resolve(null)));
    choose(hexA);
    await arrive();
    await vi.advanceTimersByTimeAsync(250);
    const old = answer;
    store.setState({ officeDays: 1 });
    details.updateDetails("travel");
    old();
    await vi.advanceTimersByTimeAsync(0);
    expect(details.getView()!.similar).toBeUndefined();
    await vi.advanceTimersByTimeAsync(250);
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(details.getView()!.similar).toMatchObject({ usesTotals: false });
  });

  it("leaves out nothing that the card shows", async () => {
    const gym = { lat: 51.5, lng: -0.1, label: "Gym" };
    const {
      card,
      choose,
      arrive,
      fromOtherTab,
      details,
      store,
      facts,
      totals,
      trains,
    } = await open({
      legs: [tube],
      normalRoute: { mins: 41, legs: [tube], walkMins: 5 },
      quickTrips: { presets: [], places: [{ ...gym, times: tripTimes }] },
    });
    // Only the space held for figures on their way is the card's own.
    const read = (root: HTMLElement) =>
      root.innerHTML.replace(/ style="min-height: [^"]*"/g, "");
    let last = "";
    /** Check a second card against the one on screen, after a change. */
    const same = async (what: string) => {
      await vi.advanceTimersByTimeAsync(0);
      const shown = read(card);
      expect(shown, `${what} changed nothing`).not.toBe(last);
      last = shown;
      expect(read(await redraw(details.getView()!)), what).toBe(shown);
    };
    const { setState } = store;
    const { updateDetails } = details;
    setState({ mode: "p90", quickTripPlaces: [gym], engineSource: "wasm" });
    choose(hexB);
    await vi.advanceTimersByTimeAsync(60);
    await same("loading");
    await arrive();
    await same("details");
    choose(hexA);
    await arrive();
    await same("another area");
    // The last area's train comes first, as only one is timed at once.
    trains[0]!(halfHourly);
    await vi.advanceTimersByTimeAsync(0);
    trains[1]!(halfHourly);
    await same("trains");
    const park = { name: "Clapham Common", lat: 51.46, lng: -0.15 };
    facts.places = { park };
    updateDetails("places");
    await same("places");
    facts.lastTrain = { weeknight: { leaveMins: 1435 } };
    updateDetails("last-train");
    await same("last train");
    facts.lineStatuses = new Map([["Victoria", severe]]);
    updateDetails("lines");
    await same("lines");
    setState({ home: { ...gym, housingGbp: 1500 }, homeDetails: "off-map" });
    updateDetails("home");
    await same("home");
    fromOtherTab(flatIn(hexA, 1650));
    await same("flats");
    setState({ officeDays: 1, railcard: "disabled" });
    updateDetails("travel");
    await same("travel");
    setState({ maxCutoffMins: 5 });
    updateDetails("limits");
    await same("commute limit");
    setState({ maxRentGbp: 500 });
    updateDetails("limits");
    await same("rent limit");
    totals.allowedAreas = new Set();
    updateDetails("limits");
    await same("other limits");
    setState({ quickTripPlaces: [{ ...gym, label: "Climbing" }] });
    updateDetails("quickTrips");
    await same("quick trips");
    setState({ comparedHexIds: [hexA], rentBedrooms: "2bed" });
    details.refreshOpenInspector();
    await same("everything");
    setState({ mode: "scheduled" });
    updateDetails("mode");
    await same("mode");
    // The new times are still on their way.
    setState({ quickTripPlaces: [{ ...gym, label: "Swim" }] });
    updateDetails("quickTrips");
    await same("a quick trip renamed while times load");
  });
});

describe("what the area details remember between opens", () => {
  beforeEach(() => {
    localStorage.clear();
    history.replaceState(null, "", "/");
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("replays a re-opened area without asking the worker again", async () => {
    const chart = chartAt(28);
    const { choose, arrive, details, explainAsks, chartAsks, trains } =
      await open({}, async (h3Index) => (h3Index === hexA ? chart : null));
    choose(hexA);
    await arrive();
    expect(explainAsks).toEqual([hexA]);
    expect(chartAsks).toEqual([hexA]);
    expect(details.getView()!.commuteByTime).toBe(chart);
    trains[0]!(halfHourly);
    await vi.advanceTimersByTimeAsync(0);
    const ridesRequest = details.getView()!.details.ridesRequest;
    choose(hexB);
    await arrive();
    expect(explainAsks).toEqual([hexA, hexB]);
    expect(chartAsks).toEqual([hexA, hexB]);
    trains[1]!(halfHourly);
    await vi.advanceTimersByTimeAsync(0);
    // Re-opening the first area replays its details, chart and train times.
    choose(hexA);
    await arrive();
    expect(explainAsks).toEqual([hexA, hexB]);
    expect(chartAsks).toEqual([hexA, hexB]);
    expect(trains.length).toBe(2);
    // The very same ride request, so the timing replays from its answer too.
    expect(details.getView()!.details.ridesRequest).toBe(ridesRequest);
    expect(details.getView()!.commuteByTime).toBe(chart);
    expect(details.getView()!.trainFrequency).not.toBeUndefined();
  });

  it("asks again when a filter changes the answer, and shows fresh times", async () => {
    const first = chartAt(30);
    const second = chartAt(40);
    const { choose, arrive, details, store, times, explainAsks, chartAsks } =
      await open({}, async (h3Index, ask) =>
        h3Index === hexA ? (ask === 1 ? first : second) : null,
      );
    choose(hexA);
    await arrive();
    expect(details.getView()!.commuteByTime).toBe(first);
    // Changing a filter recomputes the map, as the settings screen does.
    store.setState({ includeHighSpeed: false });
    times.revision += 1;
    choose(hexA);
    await arrive();
    // The route may have changed, so neither the details nor the chart replay.
    expect(explainAsks.length).toBe(2);
    expect(chartAsks.length).toBe(2);
    expect(details.getView()!.commuteByTime).toBe(second);
  });

  it("keeps nothing from a new map, even with the same settings", async () => {
    const chart = chartAt(30);
    const fresh = chartAt(35);
    let latest: CommuteByTime = chart;
    const { choose, arrive, details, times, explainAsks, chartAsks } =
      await open({}, async () => latest);
    choose(hexA);
    await arrive();
    expect(chartAsks.length).toBe(1);
    // New data can move the trains without any setting changing.
    details.prepareForNewTimes();
    times.revision += 1;
    latest = fresh;
    choose(hexB);
    await arrive();
    choose(hexA);
    await arrive();
    // The chart asks the very same question as before, so it has to be redone.
    expect(explainAsks.length).toBe(3);
    expect(chartAsks).toEqual([hexA, hexB, hexA]);
    expect(details.getView()!.commuteByTime).toBe(fresh);
  });

  it("evicts the least recently used area past 8 entries", async () => {
    const { choose, arrive, store, explainAsks, chartAsks } = await open(
      {},
      async (_, ask) => chartAt(20 + ask),
    );
    const hexes = store.state.cells.slice(0, 9).map((cell) => cell.h3Index);
    expect(hexes.length).toBe(9);
    for (const hex of hexes.slice(0, 8)) {
      choose(hex);
      await arrive();
    }
    expect(explainAsks.length).toBe(8);
    expect(chartAsks.length).toBe(8);
    // Touch the oldest entry so the second one becomes least recently used.
    choose(hexes[0]!);
    await arrive();
    expect(explainAsks.length).toBe(8);
    expect(chartAsks.length).toBe(8);
    // Opening a ninth area evicts hexes[1], while keeping hexes[0].
    choose(hexes[8]!);
    await arrive();
    expect(explainAsks.length).toBe(9);
    expect(chartAsks.length).toBe(9);
    choose(hexes[0]!);
    await arrive();
    expect(explainAsks.length).toBe(9);
    expect(chartAsks.length).toBe(9);
    choose(hexes[1]!);
    await arrive();
    expect(explainAsks.length).toBe(10);
    expect(chartAsks.length).toBe(10);
  });

  it("busts cached details and charts when time, mode, access, walk speed, or buses change", async () => {
    const { choose, arrive, store, explainAsks, chartAsks } = await open(
      {},
      async (_, ask) => chartAt(25 + ask),
    );
    choose(hexA);
    await arrive();
    expect(explainAsks).toEqual([hexA]);
    expect(chartAsks).toEqual([hexA]);

    // Changing arrival time or day-kind invalidates the explanation key.
    store.setState({ morningArriveMins: 510 });
    choose(hexA);
    await arrive();
    expect(explainAsks.length).toBe(2);

    store.setState({ mode: "scheduled" });
    choose(hexA);
    await arrive();
    expect(explainAsks.length).toBe(3);

    // Changing access mode, walk speed, or buses ready invalidates both caches.
    store.setState({ accessMode: "walk,cycle" });
    choose(hexA);
    await arrive();
    expect(explainAsks.length).toBe(4);
    expect(chartAsks.length).toBe(2);

    store.setState({ walkSpeed: "slower" });
    choose(hexA);
    await arrive();
    expect(explainAsks.length).toBe(5);
    expect(chartAsks.length).toBe(3);

    store.setState({ busesReady: true });
    choose(hexA);
    await arrive();
    expect(explainAsks.length).toBe(6);
    expect(chartAsks.length).toBe(4);

    store.setState({ drivesReady: true });
    choose(hexA);
    await arrive();
    expect(explainAsks.length).toBe(7);
    expect(chartAsks.length).toBe(5);

    // Changing quick-trip places busts the explanation cache, not the chart.
    store.setState({
      quickTripPlaces: [{ lat: 51.5, lng: -0.1, label: "Gym" }],
    });
    choose(hexA);
    await arrive();
    expect(explainAsks.length).toBe(8);
    expect(chartAsks.length).toBe(5);
  });

  it("does not clobber a cached area's chart when an older chart request finishes late", async () => {
    const chartA = chartAt(28);
    const chartB = chartAt(36);
    let resolveB!: (value: CommuteByTime | null) => void;
    const { choose, arrive, details, chartAsks } = await open(
      {},
      (h3Index) =>
        h3Index === hexA
          ? Promise.resolve(chartA)
          : new Promise<CommuteByTime | null>((resolve) => {
              resolveB = resolve;
            }),
    );
    // Warm hexA in both caches.
    choose(hexA);
    await arrive();
    expect(details.getView()!.commuteByTime).toBe(chartA);

    // Open uncached hexB (chart still in flight), then switch back to cached hexA.
    choose(hexB);
    await arrive();
    expect(details.getView()!.commuteByTime).toBeUndefined();
    choose(hexA);
    await arrive();
    expect(details.getView()!.commuteByTime).toBe(chartA);

    // hexB's late chart resolves: hexA stays intact, and hexB is cached for next time.
    resolveB(chartB);
    await vi.advanceTimersByTimeAsync(0);
    expect(details.getView()!.commuteByTime).toBe(chartA);

    choose(hexB);
    await arrive();
    expect(details.getView()!.commuteByTime).toBe(chartB);
    expect(chartAsks).toEqual([hexA, hexB]);
  });

  it("replays a chart that arrives after the inspector closes", async () => {
    const chartA = chartAt(28);
    let resolveA!: (value: CommuteByTime | null) => void;
    const { choose, arrive, details, explainAsks, chartAsks } = await open(
      {},
      () =>
        new Promise<CommuteByTime | null>((resolve) => {
          resolveA = resolve;
        }),
    );
    choose(hexA);
    await arrive();
    expect(details.getView()!.commuteByTime).toBeUndefined();

    details.closeInspector();
    resolveA(chartA);
    await vi.advanceTimersByTimeAsync(0);

    // Re-opening hexA replays both its explanation and the now-cached chart.
    choose(hexA);
    await arrive();
    expect(details.getView()!.commuteByTime).toBe(chartA);
    expect(explainAsks).toEqual([hexA]);
    expect(chartAsks).toEqual([hexA]);
  });

  it("replays a chart that arrives after switching to an uncached area in flight", async () => {
    const chartA = chartAt(28);
    let resolveA!: (value: CommuteByTime | null) => void;
    const { choose, arrive, details, explainAsks, chartAsks } = await open(
      {},
      () =>
        new Promise<CommuteByTime | null>((resolve) => {
          resolveA = resolve;
        }),
    );
    choose(hexA);
    await arrive();
    expect(details.getView()!.commuteByTime).toBeUndefined();

    // Switch to hexB while hexB's explanation is still in flight.
    choose(hexB);
    resolveA(chartA);
    await vi.advanceTimersByTimeAsync(0);

    // Re-opening hexA renders the cached chart instead of hanging on loading.
    choose(hexA);
    await arrive();
    expect(details.getView()!.commuteByTime).toBe(chartA);
    expect(explainAsks).toEqual([hexA, hexB]);
    expect(chartAsks).toEqual([hexA]);
  });

  it("retries cleanly on re-open when an in-flight chart fails while closed", async () => {
    const chartA = chartAt(28);
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: (value: CommuteByTime | null) => void;
    const { choose, arrive, details, explainAsks, chartAsks } = await open(
      {},
      (_, ask) => {
        if (ask === 1) {
          return new Promise<CommuteByTime | null>((_, reject) => {
            rejectFirst = reject;
          });
        }
        if (ask === 2) {
          return new Promise<CommuteByTime | null>((resolve) => {
            resolveSecond = resolve;
          });
        }
        return Promise.resolve(chartA);
      },
    );

    // First attempt rejects after the inspector closes.
    choose(hexA);
    await arrive();
    details.closeInspector();
    rejectFirst(new Error("worker error"));
    await vi.advanceTimersByTimeAsync(0);

    // Second attempt resolves to null after the inspector closes.
    choose(hexA);
    await arrive();
    expect(details.getView()!.commuteByTime).toBeUndefined();
    details.closeInspector();
    resolveSecond(null);
    await vi.advanceTimersByTimeAsync(0);

    // Third attempt succeeds and renders the chart on re-open.
    choose(hexA);
    await arrive();
    expect(details.getView()!.commuteByTime).toBe(chartA);
    expect(explainAsks).toEqual([hexA]);
    expect(chartAsks).toEqual([hexA, hexA, hexA]);
  });

  it("does not cache a failed or null chart and retries it on re-open", async () => {
    const chartA = chartAt(28);
    const chartB = chartAt(36);
    let hexAAsks = 0;
    const { choose, arrive, details, explainAsks, chartAsks } = await open(
      {},
      async (h3Index) => {
        if (h3Index === hexB) return chartB;
        hexAAsks += 1;
        if (hexAAsks === 1) throw new Error("worker failed");
        if (hexAAsks === 2) return null;
        return chartA;
      },
    );

    // A rejected chart leaves the chart out while open and is not cached.
    choose(hexA);
    await arrive();
    expect(details.getView()!.commuteByTime).toBeNull();

    // Switching away and back retries and gets null, still not cached.
    choose(hexB);
    await arrive();
    expect(details.getView()!.commuteByTime).toBe(chartB);
    choose(hexA);
    await arrive();
    expect(details.getView()!.commuteByTime).toBeNull();

    // Closing and re-opening retries again and renders the fresh chart.
    details.closeInspector();
    choose(hexA);
    await arrive();
    expect(details.getView()!.commuteByTime).toBe(chartA);
    expect(explainAsks).toEqual([hexA, hexB]);
    expect(chartAsks).toEqual([hexA, hexB, hexA, hexA]);
  });

  it("keeps cached explanations in sync once quick trips finish timing", async () => {
    const { choose, arrive, details, store, explainAsks } = await open({
      quickTripsStatus: "timing",
      quickTrips: undefined,
    });
    choose(hexA);
    await arrive();
    expect(details.getView()!.details.quickTripsStatus).toBe("timing");

    // Simulate refreshQuickTrips finishing and updating the active explanation.
    const timed = {
      ...store.state.explanation!,
      quickTripsStatus: undefined,
      quickTrips: { presets: [], places: [] },
    };
    store.setState({ explanation: timed });
    details.updateDetails("quickTrips");

    // Switching away and back replays the timed explanation without re-asking.
    choose(hexB);
    await arrive();
    choose(hexA);
    await arrive();
    expect(explainAsks).toEqual([hexA, hexB]);
    expect(details.getView()!.details.quickTripsStatus).toBeUndefined();
    expect(details.getView()!.details.quickTrips).toEqual({
      presets: [],
      places: [],
    });
  });

  it("requests area totals once details finish loading in total-budget mode", async () => {
    const { choose, arrive, details, store, totals } = await open();
    const refreshTotals = vi.spyOn(totals, "refreshTotals");
    store.setState({
      isTotalBudget: true,
      areaFigures: engine.getAreaFigures(),
    });

    choose(hexA);
    await vi.advanceTimersByTimeAsync(60);
    expect(details.getView()!.details.loading).toBe(true);
    expect(refreshTotals).not.toHaveBeenCalled();

    // Still loading: must not request totals prematurely.
    details.refreshOpenInspector();
    expect(refreshTotals).not.toHaveBeenCalled();

    // Once details arrive without areaTotals, refreshTotals runs once.
    await arrive();
    expect(details.getView()!.details.loading).toBeUndefined();
    expect(refreshTotals).toHaveBeenCalledTimes(1);

    // Once areaTotals are present, refreshing the open inspector does not re-trigger.
    totals.areaTotals = new Map([[hexA, 2100]]);
    details.refreshOpenInspector();
    expect(refreshTotals).toHaveBeenCalledTimes(1);
  });

  it("propagates cleared and updated areaTotals immediately on travel option changes", async () => {
    const { card, choose, arrive, details, store, totals } = await open();
    const initialTotals = new Map<string, number>([
      [hexA, 2100],
      ["hex-2", 1800],
      ["hex-3", 1950],
      ["hex-4", 2250],
      ["hex-5", 2400],
    ]);
    store.setState({
      isTotalBudget: true,
      areaFigures: engine.getAreaFigures(),
    });
    totals.areaTotals = initialTotals;

    choose(hexA);
    await arrive();
    expect(details.getView()!.areaTotals).toBe(initialTotals);
    expect(
      card.querySelector('.area-answer__cost .verdict-dot[data-percentile-metric="total"]'),
    ).not.toBeNull();

    // Changing travel options clears totals until recomputed; dot disappears immediately.
    store.setState({ officeDays: 3, railcard: "anytime", parkingGbp: 8 });
    totals.areaTotals = null;
    details.updateDetails("travel");
    expect(details.getView()!.areaTotals).toBeNull();
    expect(card.querySelector(".area-answer__cost .verdict-dot")).toBeNull();

    // Updated totals propagate back to the view and restore the dot.
    const updatedTotals = new Map<string, number>([
      [hexA, 2020],
      ["hex-2", 1760],
      ["hex-3", 1900],
      ["hex-4", 2180],
      ["hex-5", 2320],
    ]);
    totals.areaTotals = updatedTotals;
    details.updateDetails("travel");
    expect(details.getView()!.areaTotals).toBe(updatedTotals);
    expect(
      card.querySelector('.area-answer__cost .verdict-dot[data-percentile-metric="total"]'),
    ).not.toBeNull();
  });
});
