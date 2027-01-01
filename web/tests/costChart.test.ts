// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildHexProperties } from "../src/map/hexLayer";
import { createInitialAppState, type AppState } from "../src/state/appState";
import * as chartFigures from "../src/ui/topAreas/chartFigures";
import { setPlaceFinder } from "../src/ui/areaName";
import {
  describeDeals,
  findBestDeals,
  type ChartDot,
} from "../src/ui/topAreas/deals";
import type { ShortlistPanel } from "../src/ui/topAreas/panel";
import type { AreaFigures, HexCommuteCell } from "../src/worker/types";
import { matchWidth } from "./setup";
import { createPanel, makeViewState } from "./topAreasPanel";

afterEach(() => setPlaceFinder(null));

/** Put a few areas with the same time and cost around one station. */
const around = (station: string, mins: number, gbp: number, count = 3) =>
  Array.from(
    { length: count },
    (_, i): ChartDot => ({
      h3Index: `${station} ${mins} ${i}`,
      mins,
      gbp,
      upTo: false,
      station,
    }),
  );
const names = (dots: readonly ChartDot[]) =>
  findBestDeals(dots).map(({ station, mins }) => `${station} ${mins}`);

describe("findBestDeals", () => {
  it("leaves out places that another beats on both time and cost", () => {
    const dots = [
      ...around("Hackney", 22, 2000),
      ...around("Slow", 30, 2100),
      ...around("Leyton", 32, 1760),
      ...around("Slower", 45, 1760),
    ];
    expect(names(dots)).toEqual(["Hackney 22", "Leyton 32"]);
  });

  it("ignores a lone cheap area until three around a station do as well", () => {
    const lucky = around("Leyton", 24, 1500, 1);
    const dots = [...around("Hackney", 22, 2000), ...lucky];
    expect(names(dots)).toEqual(["Hackney 22"]);
    expect(names([...dots, ...around("Leyton", 30, 1600, 1)])).toEqual(["Hackney 22"]);
    // The third area sets the figures, as only then do three do as well.
    expect(names([...dots, ...around("Leyton", 30, 1600, 2)])).toEqual([
      "Hackney 22",
      "Leyton 30",
    ]);
    // Areas around other stations don't count.
    expect(names([...dots, ...around("Stratford", 30, 1600, 2)])).toEqual(["Hackney 22"]);
  });

  it("needs a saving worth having in all, and for every minute", () => {
    const from = around("Hackney", 20, 2000);
    expect(names([...from, ...around("A", 26, 1951)])).toHaveLength(1);
    expect(names([...from, ...around("A", 26, 1950)])).toHaveLength(2);
    expect(names([...from, ...around("A", 50, 1851)])).toHaveLength(1);
    expect(names([...from, ...around("A", 50, 1850)])).toHaveLength(2);
  });

  it("keeps the cheaper of two that are close in time", () => {
    const from = around("Hackney", 10, 2300);
    const dots = [...from, ...around("A", 30, 1900), ...around("B", 31, 1800)];
    expect(names(dots)).toEqual(["Hackney 10", "B 31"]);
  });

  it("lists at most five, from quickest to cheapest", () => {
    const dots = Array.from({ length: 12 }, (_, i) =>
      around(`S${i}`, 5 + i * 5, 3000 - i * 100),
    ).flat();
    const deals = findBestDeals(dots.reverse());
    expect(deals.length).toBeGreaterThan(2);
    expect(deals.length).toBeLessThanOrEqual(5);
    expect(deals.at(-1)!.station).toBe("S11");
    expect(deals.map((deal) => deal.mins)).toEqual(
      deals.map((deal) => deal.mins).sort((a, b) => a - b),
    );
  });
});

describe("describeDeals", () => {
  const [hackney, leyton, barking] = [
    around("Hackney", 22, 2003, 1)[0]!,
    around("Leyton Station (Bus)", 32, 1761, 1)[0]!,
    around("Barking", 50, 1600, 1)[0]!,
  ];

  it("gives the step that saves the most for each minute", () => {
    const text =
      "10 more minutes saves about \u00a3240 a month: 32 min near Leyton, against 22 min near Hackney.";
    expect(describeDeals([hackney, leyton, barking])).toBe(text);
    const slow = { ...hackney, station: "Bank", mins: 2, gbp: 2100 };
    expect(describeDeals([slow, hackney, leyton])).toBe(text);
  });

  it("names the place, or the stations if both are in one place", () => {
    setPlaceFinder((h3Index) => (h3Index === barking.h3Index ? "Essex" : "Lea"));
    expect(describeDeals([hackney, barking])).toContain(
      "50 min near Essex, against 22 min near Lea.",
    );
    expect(describeDeals([hackney, leyton])).toContain(
      "32 min near Leyton stop, against 22 min near Hackney.",
    );
  });

  it("says so when a longer commute isn't worth it, or areas are too few", () => {
    expect(describeDeals([hackney])).toBe(
      "Within your limits, a longer commute doesn't save much. The best deal is 22 min, near Hackney.",
    );
    expect(describeDeals([])).toContain("too few areas");
  });
});

describe("chart", () => {
  const cell = (
    station: string,
    p90Mins: number,
    i: number,
  ): HexCommuteCell => ({
    h3Index: `${station.split(" ")[0]} ${i}`,
    scheduledMins: p90Mins,
    p50Mins: p90Mins,
    p90Mins,
    medianRentGbp: 1500,
    medianPriceKGbp: 0,
    nearestStationName: station,
  });
  const cells = [
    ...[0, 1, 2].map((i) => cell("Hackney", 20, i)),
    ...[0, 1, 2].map((i) => cell("Leyton Station (Bus)", 40, i)),
    cell("Unpriced", 30, 0),
    cell("Too far", 90, 0),
  ];
  const totals = new Map(
    cells.flatMap(({ h3Index, p90Mins }) =>
      h3Index.startsWith("Unpriced") ? [] : [[h3Index, 2400 - p90Mins! * 10]],
    ),
  );
  const areaFigures = { councilTaxBandDGbp: Uint16Array.of(1) } as unknown as AreaFigures;
  const onShow = vi.fn();
  const onPick = vi.fn();
  const onNumber = vi.fn();
  /** What redraws each canvas, which browsers only call once it is observed. */
  const observed = new Map<object, { canvas: Element; redraw: () => void }>();
  let drawer: HTMLElement;
  let panel: ShortlistPanel;

  const update = (
    patch: Partial<AppState> = {},
    areaTotals: ReadonlyMap<string, number> | null = totals,
  ) => {
    const state = { ...createInitialAppState(), cells, areaFigures, loading: false, ...patch };
    panel.updateChart({ ...state, hexes: buildHexProperties(state.cells, { ...state, areaTotals }) });
  };
  const text = (part: string) => drawer.querySelector(`.cost-chart__${part}`)!.textContent;
  /** Report each observed canvas's size, as browsers do at first too. */
  const reportSizes = () => observed.forEach(({ redraw }) => redraw());
  /** Give the canvas a size on screen, and note where the deals are drawn. */
  const watchDrawing = () => {
    const canvas = drawer.querySelector("canvas")!;
    const arc = vi.fn();
    const context = new Proxy(
      {},
      { get: (_, key) => (key === "arc" ? arc : () => {}), set: () => true },
    );
    canvas.getContext = (() => context) as never;
    vi.spyOn(canvas, "clientHeight", "get").mockReturnValue(228);
    const width = vi.spyOn(canvas, "clientWidth", "get").mockReturnValue(354);
    return { canvas, width, arc };
  };
  const toggle = () => drawer.querySelector<HTMLElement>(".cost-chart-toggle")!.click();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly redraw: () => void;
        constructor(redraw: () => void) {
          this.redraw = redraw;
        }
        observe(canvas: Element) {
          observed.set(this, { canvas, redraw: this.redraw });
        }
        disconnect() {
          observed.delete(this);
        }
      },
    );
    const root = document.createElement("aside");
    document.body.replaceChildren(root);
    panel = createPanel(root, { onNeedTotals: onShow, onNumber, onSelectHex: onPick });
    panel.update(makeViewState());
    panel.expand();
    drawer = root.querySelector("section")!;
  });
  afterEach(() => panel.dispose());

  it("does nothing until it is on screen", () => {
    update();
    expect(text("summary")).toBe("");
    panel.collapse();
    toggle();
    onShow.mockClear();
    update();
    expect(text("summary")).toBe("");
    expect(onShow).not.toHaveBeenCalled();
    panel.expand();
    expect(onShow).toHaveBeenCalledOnce();
    expect(text("summary")).toContain("20 more minutes saves about \u00a3200");
  });

  it("leaves out what the map fades, and counts areas without a total", () => {
    toggle();
    update();
    expect(text("count")).toMatch(/^6 areas shown\. 1 left out/);
    expect(drawer.querySelectorAll(".cost-chart li")).toHaveLength(2);
    expect(drawer.querySelector(".cost-chart li:last-child")!.textContent).toContain(
      "Leyton40 min",
    );
    expect(drawer.querySelector(".cost-chart .figure-info")!.getAttribute("aria-label")).toBe(
      "Explain this chart",
    );
    update({ maxCutoffMins: 90 });
    expect(text("count")).toMatch(/^7 areas/);
    update({ maxCutoffMins: 30 });
    expect(text("summary")).toContain("Within your limits");
    expect(drawer.querySelectorAll(".cost-chart li")).toHaveLength(1);
  });

  it("names the view and says when it waits for or lacks totals", () => {
    toggle();
    update({ mode: "p50", coupleMode: true });
    expect(text("x")).toBe("Longer Commute in Minutes (Typical Day)");
    update({}, null);
    expect(text("summary")).toContain("Working out");
    update({ cells: [], loading: true });
    expect(text("summary")).toContain("Working out");
    panel.updateChart({ ...createInitialAppState(), cells, areaFigures, loading: false, hexes: [] });
    expect(text("summary")).toContain("Working out");
    update({ maxCutoffMins: 15 });
    expect(text("summary")).toContain("No area with a known total cost");
    update({ areaFigures: null }, null);
    expect(text("summary")).toContain("unavailable");
  });

  it("fills a phone's panel while it is open, and names its button", () => {
    const handle = drawer.querySelector<HTMLElement>(".sheet-handle")!;
    const isTall = () => handle.getAttribute("aria-pressed") === "true";
    const button = drawer.querySelector(".cost-chart-toggle")!;
    toggle();
    expect([isTall(), button.textContent]).toEqual([true, "Show list"]);
    // Closing the panel makes it short again, so opening it must not.
    panel.collapse();
    expect(isTall()).toBe(false);
    panel.expand();
    expect(isTall()).toBe(true);
    // Someone can still make it short, and new figures leave it so.
    handle.click();
    update();
    expect(isTall()).toBe(false);
    handle.click();
    toggle();
    expect([isTall(), button.textContent]).toEqual([false, "Show chart"]);
  });

  it("describes the chart in words", () => {
    toggle();
    update();
    const summary = drawer.querySelector(".cost-chart__summary")!;
    const said = summary.firstChild;
    update();
    expect(summary.getAttribute("role")).toBe("status");
    expect(summary.firstChild).toBe(said);
    const canvas = drawer.querySelector("canvas")!;
    expect(canvas.getAttribute("aria-label")).toBe(
      `Commute against cost. ${text("summary")}`,
    );
  });

  it("draws the deals once the canvas has a size, then new figures and sizes", () => {
    const { canvas, width, arc } = watchDrawing();
    const drawnAt = () => {
      arc.mockClear();
      reportSizes();
      return arc.mock.calls.map(([x]) => x);
    };
    toggle();
    update();
    expect([...observed.values()].map((entry) => entry.canvas)).toEqual([canvas]);
    // Each minute is 5px wide, after 42px for the costs.
    expect(drawnAt()).toEqual([142, 242]);
    update({ maxCutoffMins: 30 });
    expect(observed.size).toBe(1);
    expect(drawnAt()).toEqual([242]);
    width.mockReturnValue(204);
    expect(drawnAt()).toEqual([142]);
    panel.dispose();
    expect(observed.size).toBe(0);
  });

  it("works out its rows only for new figures, not as the list redraws", () => {
    const describeDeal = vi.spyOn(chartFigures, "describeDeal");
    toggle();
    update();
    expect(describeDeal).toHaveBeenCalledTimes(2);
    panel.update(makeViewState({ loading: true }));
    toggle();
    panel.update(makeViewState());
    panel.collapse();
    panel.update(makeViewState({ loading: true }));
    expect(describeDeal).toHaveBeenCalledTimes(2);
    panel.expand();
    toggle();
    expect(describeDeal).toHaveBeenCalledTimes(4);
  });

  it("numbers its own deals on the map, and goes through them on a phone", () => {
    window.matchMedia = (query) => matchWidth(query, 390);
    toggle();
    update();
    const ids = ["Hackney 2", "Leyton 2"];
    expect(onNumber).toHaveBeenLastCalledWith(ids);
    drawer.querySelectorAll<HTMLElement>(".cost-chart li button")[1]!.click();
    panel.update(makeViewState({ selectedHexId: ids[1]! }));
    expect(panel.isExpanded()).toBe(false);
    expect(onNumber).toHaveBeenLastCalledWith(ids);
    expect(panel.getSteps()).toMatchObject({
      rank: 2,
      total: "2 best deals",
      previous: { hexId: ids[0], name: "Hackney" },
    });
    setPlaceFinder(() => "Lea");
    expect(panel.getSteps()!.previous!.name).toBe("Lea near Hackney");
    // New limits change what is listed, even behind the details.
    update({ maxCutoffMins: 30 });
    panel.update(makeViewState({ selectedHexId: ids[1]! }));
    expect(onNumber).toHaveBeenLastCalledWith([expect.any(String)]);
    expect(panel.getSteps()).toBeUndefined();
  });

  it("opens a deal's own area from the list", () => {
    toggle();
    update();
    drawer.querySelectorAll<HTMLElement>(".cost-chart li button")[1]!.click();
    expect(onPick).toHaveBeenCalledExactlyOnceWith("Leyton 2");
    expect(panel.isExpanded()).toBe(true);
  });

  it("opens the dot under a mouse, or the deal nearest to a finger", () => {
    const canvas = drawer.querySelector("canvas")!;
    vi.spyOn(canvas, "clientWidth", "get").mockReturnValue(354);
    vi.spyOn(canvas, "clientHeight", "get").mockReturnValue(228);
    const context = new Proxy({}, { get: () => () => {}, set: () => true });
    canvas.getContext = (() => context) as never;
    // Each minute is 5px wide, and each pound 0.4px high up to 2,500.
    const press = (mins: number, gbp: number, pointerType: string) => {
      onPick.mockClear();
      const event = new MouseEvent("click", { bubbles: true });
      Object.defineProperties(event, {
        offsetX: { value: 42 + mins * 5 },
        offsetY: { value: 8 + (2500 - gbp) * 0.4 },
        pointerType: { value: pointerType },
      });
      canvas.dispatchEvent(event);
      return onPick.mock.lastCall?.[0];
    };
    toggle();
    update({ cells: [...cells, cell("Lone", 50, 0)] }, new Map([...totals, ["Lone 0", 2400]]));
    expect(press(50, 2400, "mouse")).toBe("Lone 0");
    expect(press(41, 2000, "mouse")).toBe("Leyton 2");
    expect(press(50, 2200, "mouse")).toBeUndefined();
    expect(press(50, 2200, "touch")).toBe("Leyton 2");
    expect(press(2, 2100, "touch")).toBe("Hackney 2");
  });
});
