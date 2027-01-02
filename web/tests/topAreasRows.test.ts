// @vitest-environment jsdom
import { latLngToCell } from "h3-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAreaTravel } from "../src/ui/monthlyCost";
import {
  buildAreaRouteLines,
  extractRouteLines,
  getAreaRouteLines,
} from "../src/ui/routeLines";
import type { AreaTravel, HexCommuteCell, RouteLeg } from "../src/worker/types";
import {
  cleanupAppHarness,
  el,
  engine,
  listeners,
  next,
  reply,
  resetAppHarness,
  route,
  h3Index,
  secondH3Index,
} from "./appTestHarness";
import { createPanel, makeViewState } from "./topAreasPanel";

function makeLeg(
  routeName: string,
  mode?: RouteLeg["mode"],
): RouteLeg {
  return {
    routeName,
    mode,
    fromStop: "Stop A",
    toStop: "Stop B",
    durationMins: 12,
    cancelRatePct: 1,
    p90DelayMins: 2,
  };
}

function makeCell(
  lat: number,
  lon: number,
  id: string,
  name: string,
  mins: number,
  rent: number,
): HexCommuteCell {
  return {
    h3Index: latLngToCell(lat, lon, 9),
    scheduledMins: mins - 4,
    p50Mins: mins - 2,
    p90Mins: mins,
    medianRentGbp: rent + 200,
    medianRent1BedGbp: rent,
    medianPriceKGbp: 480,
    bestStationId: id,
    bestStationName: name,
    walkMins: 5,
  };
}

function makeTravel(
  entries: readonly {
    readonly hexId: string;
    readonly legs: readonly RouteLeg[] | null;
    readonly pinBLegs?: readonly RouteLeg[] | null;
  }[],
): AreaTravel {
  const routes = entries.flatMap((entry) =>
    entry.pinBLegs !== undefined
      ? [
          { legs: entry.legs, officeWalkMins: 0 },
          { legs: entry.pinBLegs, officeWalkMins: 0 },
        ]
      : [{ legs: entry.legs, officeWalkMins: 0 }],
  );
  const hasB = entries.some((entry) => entry.pinBLegs !== undefined);
  const pinA = new Uint32Array(entries.length);
  const pinB = hasB ? new Uint32Array(entries.length) : null;
  let routeIdx = 0;
  for (let i = 0; i < entries.length; i += 1) {
    pinA[i] = routeIdx++;
    if (pinB) {
      pinB[i] = entries[i]!.pinBLegs !== undefined ? routeIdx++ : pinA[i]!;
    }
  }
  return {
    h3Indexes: entries.map(({ hexId }) => hexId),
    travelGbp: Float64Array.from(entries, () => 180),
    upTo: new Set(),
    routeLines: buildAreaRouteLines({ routes, pinA, pinB }),
  };
}

describe("routeLines helpers", () => {
  it("extracts ordered unique transit lines using mode-tag classes and skips walks", () => {
    const lines = extractRouteLines([
      makeLeg("Station entry"),
      makeLeg("Piccadilly line to Cockfosters", "tube"),
      makeLeg("Transfer"),
      makeLeg("Victoria line to Brixton", "tube"),
      makeLeg("Piccadilly line to Uxbridge", "tube"),
      makeLeg("Bus 73", "bus"),
      makeLeg("Bus 29", "bus"),
      makeLeg("Mildmay", "overground"),
      makeLeg("Elizabeth line", "elizabeth"),
      makeLeg("DLR", "dlr"),
      makeLeg("Thameslink", "national_rail"),
    ]);

    expect(lines).toEqual([
      {
        label: "Piccadilly line",
        className: "mode-tag mode-tag--tube mode-tag--tube-piccadilly",
      },
      {
        label: "Victoria line",
        className: "mode-tag mode-tag--tube mode-tag--tube-victoria",
      },
      {
        label: "Bus",
        className: "mode-tag mode-tag--bus",
      },
      {
        label: "Mildmay line",
        className: "mode-tag mode-tag--overground mode-tag--overground-mildmay",
      },
      {
        label: "Elizabeth line",
        className: "mode-tag mode-tag--elizabeth",
      },
      {
        label: "DLR",
        className: "mode-tag mode-tag--dlr",
      },
      {
        label: "Thameslink",
        className:
          "mode-tag mode-tag--national_rail mode-tag--national_rail-thameslink",
      },
    ]);
  });

  it("returns undefined for walk-only routes or missing areaTravel, and merges couple-mode lines", () => {
    const travel = makeTravel([
      { hexId: "hex_walk", legs: [] },
      {
        hexId: "hex_couple",
        legs: [makeLeg("Northern line", "tube")],
        pinBLegs: [
          makeLeg("Northern line", "tube"),
          makeLeg("Elizabeth line", "elizabeth"),
        ],
      },
      {
        hexId: "hex_couple_b_only",
        legs: [],
        pinBLegs: [makeLeg("Victoria line", "tube")],
      },
      {
        hexId: "hex_couple_a_only",
        legs: [makeLeg("Piccadilly line", "tube")],
        pinBLegs: [],
      },
    ]);

    expect(getAreaRouteLines(undefined, "hex_couple")).toBeUndefined();
    expect(getAreaRouteLines(travel, "hex_missing")).toBeUndefined();
    expect(getAreaRouteLines(travel, "hex_walk")).toBeUndefined();
    expect(getAreaRouteLines(travel, "hex_couple")).toEqual([
      {
        label: "Northern line",
        className: "mode-tag mode-tag--tube mode-tag--tube-northern",
      },
      {
        label: "Elizabeth line",
        className: "mode-tag mode-tag--elizabeth",
      },
    ]);
    expect(getAreaRouteLines(travel, "hex_couple_b_only")).toEqual([
      {
        label: "Victoria line",
        className: "mode-tag mode-tag--tube mode-tag--tube-victoria",
      },
    ]);
    expect(getAreaRouteLines(travel, "hex_couple_a_only")).toEqual([
      {
        label: "Piccadilly line",
        className: "mode-tag mode-tag--tube mode-tag--tube-piccadilly",
      },
    ]);
  });
});

describe("Top areas ranked rows: route dots and inline Compare toggle", () => {
  let host: HTMLDivElement;
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    host.remove();
  });

  it("renders sibling Compare buttons with accessible states and enforces maxCompared cap", () => {
    const onSelectArea = vi.fn();
    const onToggleCompare = vi.fn();
    const panel = createPanel(host, { onSelectArea, onToggleCompare });
    cleanup = () => panel.dispose();

    const cells = [
      makeCell(51.564, -0.106, "finsbury", "Finsbury Park", 18, 1650),
      makeCell(51.588, -0.02, "walthamstow", "Walthamstow Central", 26, 1500),
      makeCell(51.59, -0.18, "finchley", "Finchley Central", 32, 1550),
    ];

    panel.expand();
    panel.update(
      makeViewState({
        cells,
        sortBy: "commute",
        pinnedHexIds: [cells[0]!.h3Index],
        maxCompared: 2,
      }),
    );

    const items = [...host.querySelectorAll<HTMLLIElement>(".shortlist-item")];
    expect(items).toHaveLength(3);

    // Compare button is a sibling to .shortlist-row, never nested inside it.
    for (const item of items) {
      const rowBtn = item.querySelector<HTMLButtonElement>(".shortlist-row")!;
      const cmpBtn = item.querySelector<HTMLButtonElement>(".shortlist-compare")!;
      expect(rowBtn.contains(cmpBtn)).toBe(false);
      expect(cmpBtn.parentElement).toBe(item);
    }

    const [firstCmp, secondCmp, thirdCmp] = items.map(
      (item) => item.querySelector<HTMLButtonElement>(".shortlist-compare")!,
    );
    expect(firstCmp!.classList.contains("is-pinned")).toBe(true);
    expect(firstCmp!.getAttribute("aria-pressed")).toBe("true");
    expect(firstCmp!.getAttribute("aria-label")).toBe("Compare Finsbury Park");
    expect(firstCmp!.title).toBe("Take this area out of Compare");
    expect(firstCmp!.disabled).toBe(false);

    expect(secondCmp!.classList.contains("is-pinned")).toBe(false);
    expect(secondCmp!.getAttribute("aria-pressed")).toBe("false");
    expect(secondCmp!.getAttribute("aria-label")).toBe(
      "Compare Walthamstow Central",
    );
    expect(secondCmp!.disabled).toBe(false);

    // Clicking Compare calls onToggleCompare without opening the area.
    secondCmp!.click();
    expect(onToggleCompare).toHaveBeenCalledWith(cells[1]!.h3Index);
    expect(onSelectArea).not.toHaveBeenCalled();

    // At cap (2/2), unpinned buttons disable while pinned ones remain enabled.
    panel.update(
      makeViewState({
        cells,
        sortBy: "commute",
        pinnedHexIds: [cells[0]!.h3Index, cells[1]!.h3Index],
        maxCompared: 2,
      }),
    );
    expect(firstCmp!.disabled).toBe(false);
    expect(secondCmp!.disabled).toBe(false);
    expect(thirdCmp!.disabled).toBe(true);
    expect(thirdCmp!.title).toContain("Take an area out of Compare");
  });

  it("renders route line-colour dots before commute time and omits them for walk-only or unloaded routes", () => {
    const panel = createPanel(host);
    cleanup = () => panel.dispose();

    const cells = [
      makeCell(51.564, -0.106, "finsbury", "Finsbury Park", 18, 1650),
      makeCell(51.53, -0.123, "kings_cross", "King's Cross", 6, 2200),
    ];

    panel.expand();
    // Before areaTravel loads, no dots are rendered.
    panel.update(makeViewState({ cells, sortBy: "commute" }));
    expect(host.querySelectorAll(".shortlist-row__lines")).toHaveLength(0);

    // Once areaTravel loads, transit rows get ordered dots and walk-only omits them.
    const areaTravel = makeTravel([
      {
        hexId: cells[0]!.h3Index,
        legs: [
          makeLeg("Piccadilly line", "tube"),
          makeLeg("Victoria line", "tube"),
        ],
      },
      {
        hexId: cells[1]!.h3Index,
        legs: [],
      },
    ]);
    panel.update(makeViewState({ cells, sortBy: "commute", areaTravel }));

    const rows = [...host.querySelectorAll<HTMLLIElement>(".shortlist-item")];
    // King's Cross (6 min) is first in commute sort; walk-only omits dots.
    expect(rows[0]!.querySelector(".shortlist-row__lines")).toBeNull();

    // Finsbury Park (18 min) is second; has Piccadilly + Victoria dots before commute time.
    const linesEl = rows[1]!.querySelector<HTMLElement>(".shortlist-row__lines")!;
    expect(linesEl.getAttribute("aria-hidden")).toBe("true");
    expect(linesEl.getAttribute("title")).toBe("Piccadilly line, Victoria line");
    const dots = [...linesEl.querySelectorAll<HTMLElement>(".shortlist-row__line-dot")];
    expect(dots).toHaveLength(2);
    expect(dots[0]!.classList.contains("mode-tag--tube-piccadilly")).toBe(true);
    expect(dots[1]!.classList.contains("mode-tag--tube-victoria")).toBe(true);

    // Dots precede the commute span inside .shortlist-row__meta.
    const meta = rows[1]!.querySelector(".shortlist-row__meta")!;
    expect(meta.firstElementChild).toBe(linesEl);
  });

  it("does not render inline Compare buttons on Best deals chart rows", () => {
    const panel = createPanel(host);
    cleanup = () => panel.dispose();

    const cells = [
      makeCell(51.564, -0.106, "finsbury", "Finsbury Park", 18, 1800),
      makeCell(51.565, -0.107, "finsbury", "Finsbury Park", 18, 1800),
      makeCell(51.566, -0.108, "finsbury", "Finsbury Park", 18, 1800),
      makeCell(51.588, -0.02, "walthamstow", "Walthamstow Central", 28, 1500),
      makeCell(51.589, -0.021, "walthamstow", "Walthamstow Central", 28, 1500),
      makeCell(51.59, -0.022, "walthamstow", "Walthamstow Central", 28, 1500),
    ];
    panel.expand();
    panel.update(makeViewState({ cells }));
    panel.updateChart({
      areaFigures: {
        h3Indexes: cells.map(({ h3Index }) => h3Index),
        councilTaxBandDGbp: Uint16Array.from(cells, () => 1800),
        schoolWalkMins: {},
      },
      cells,
      coupleMode: false,
      loading: false,
      maxCutoffMins: 60,
      mode: "p90",
      hexes: cells.map((cell) => ({
        h3Index: cell.h3Index,
        fits: true,
        activeMins: cell.p90Mins!,
        totalGbp: cell.medianRent1BedGbp! + 250,
        totalUpTo: false,
      })) as never,
    });
    host.querySelector<HTMLButtonElement>(".cost-chart-toggle")!.click();

    const chartRows = host.querySelectorAll(".cost-chart .shortlist-item");
    expect(chartRows.length).toBeGreaterThan(0);
    expect(host.querySelectorAll(".cost-chart .shortlist-compare")).toHaveLength(0);
  });
});

describe("Top areas inline compare and route dots integration", () => {
  afterEach(() => cleanupAppHarness());

  it("keeps Top areas open when comparing multiple rows and renders route dots once AreaTravel arrives", async () => {
    resetAppHarness();
    await import("../src/main");
    const initReq = next("INIT");
    await reply({
      type: "INIT_READY",
      requestId: initReq.requestId,
      engineSource: "demo",
      areaFigures: engine.getAreaFigures(),
    });
    await route("demo", [h3Index, secondH3Index]);
    listeners.get("style.load")?.({});

    el(".shortlist-toggle").click();
    const travelReq = next("AREA_TRAVEL");
    const routes = engine.areaRoutes(travelReq.request);
    await reply({
      type: "AREA_TRAVEL_RESULT",
      requestId: travelReq.requestId,
      areaTravel: getAreaTravel(routes, travelReq.options),
    });

    const drawer = el("#shortlist-drawer");
    expect(drawer.hidden).toBe(false);
    expect(
      drawer.querySelectorAll(".shortlist-row__line-dot").length,
    ).toBeGreaterThan(0);

    const compareButtons = () => [
      ...drawer.querySelectorAll<HTMLButtonElement>(".shortlist-compare"),
    ];
    expect(compareButtons().length).toBeGreaterThanOrEqual(2);

    // Pin 1st and 2nd ranked areas directly from Top areas.
    compareButtons()[0]!.click();
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (1)");
    expect(compareButtons()[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(drawer.hidden).toBe(false);

    compareButtons()[1]!.click();
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (2)");
    expect(compareButtons()[1]!.getAttribute("aria-pressed")).toBe("true");
    // Top areas stays open so the user can keep building a comparison list.
    expect(drawer.hidden).toBe(false);
    expect(el("#comparison-tray").hidden).toBe(true);

    // Clicking the checked toggle removes the area from Compare.
    compareButtons()[0]!.click();
    expect(el(".comparison-toggle__label").textContent).toBe("Compare (1)");
    expect(compareButtons()[0]!.getAttribute("aria-pressed")).toBe("false");
  });
});
