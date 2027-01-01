// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  crowdingNote,
  describeCrowding,
  summariseCrowding,
  withSummary,
} from "../src/ui/crowding";
import type { AreaDetailsView } from "../src/app/areaDetails";
import type { ComparisonPanelViewState } from "../src/ui/comparison/panel";
import shipped from "../src/ui/crowding.json";
import { getHomeZone } from "../src/ui/outerFares";
import type { HexExplanation, RouteLeg, TransitMode } from "../src/worker/types";
import { renderElement } from "./renderElement";

function ride(
  mode: TransitMode,
  routeName: string,
  stops: readonly string[],
  departureMins: number,
  durationMins = 10,
): RouteLeg {
  return {
    mode,
    routeName,
    fromStop: stops[0]!,
    toStop: stops.at(-1)!,
    viaStops: stops.slice(1, -1),
    viaDepartureMins: stops
      .slice(1, -1)
      .map((_, index) => departureMins + 2 * (index + 1)),
    departureMins,
    durationMins,
    cancelRatePct: 0,
    p90DelayMins: 0,
  };
}

const CENTRAL = ["Stratford", "Mile End", "Bethnal Green", "Liverpool Street"].map(
  (name) => `${name} (Central)`,
);
const morning = ride("tube", "Central line to Ealing Broadway", CENTRAL, 510);
const train = ride(
  "national_rail",
  "Greater Anglia to Stratford",
  ["Romford", "Stratford"],
  490,
);
const bus = ride("bus", "25 to City Thameslink", ["Ilford (Bus)", "Stratford (Bus)"], 480);
/** Run the same train at another time. */
const leaving = (leg: RouteLeg, mins: number): RouteLeg => ({
  ...leg,
  departureMins: mins,
  viaDepartureMins: leg.viaDepartureMins!.map(
    (time) => time + mins - leg.departureMins!,
  ),
});
const walk: RouteLeg = {
  ...ride("bus", "Station exit", ["Stratford (Central)", "Stratford"], 0),
  mode: undefined,
};

// Use real autumn 2025 figures, fixed here so the yearly update can't fail.
const figures = {
  times: [510, 540, 570, 600, 1050],
  lines: {
    "Central line": {
      "Stratford > Mile End": [50, 49, 41, 30, 21],
      "Mile End > Bethnal Green": [58, 56, 50, 38, 24],
      "Bethnal Green > Liverpool Street": [61, 59, 55, 41, 25],
      "Liverpool Street > Bethnal Green": [14, 12, 10, 9, 57],
      "Bethnal Green > Mile End": [12, 11, 9, 8, 56],
      "Mile End > Stratford": [11, 10, 9, 8, 50],
    },
    "Hammersmith & City line": {
      "King's Cross St. Pancras > Farringdon": [60, 55, 40, 30, 25],
    },
  },
};

const summarise = (legs: RouteLeg[], pinBLegs?: RouteLeg[]) =>
  summariseCrowding({ legs, pinBLegs }, figures);
const explanation = (legs: RouteLeg[], pinBLegs?: RouteLeg[]) =>
  ({ legs, pinBLegs }) as unknown as HexExplanation;

describe("summariseCrowding", () => {
  it("finds the fullest stretch of a ride at the time it is reached", () => {
    expect(summarise([walk, morning, walk])).toEqual({
      band: "Very busy",
      hop: expect.objectContaining({
        from: "Bethnal Green",
        to: "Liverpool Street",
        passengers: 610,
        seats: 272,
      }),
      gaps: "",
    });
    // The same trains are quieter an hour and a half later.
    const later = summarise([leaving(morning, 590)]);
    expect(later?.hop?.passengers).toBe(410);
    expect(later?.band).toBe("Standing likely");
  });

  it("judges the way home by its own direction and time", () => {
    const home = [...CENTRAL].reverse();
    const evening = ride("tube", "Central line to Epping", home, 1050);
    expect(summarise([evening])?.hop).toMatchObject({
      from: "Liverpool Street",
      to: "Bethnal Green",
      passengers: 570,
    });
    // Riding out in the morning is against the flow.
    expect(summarise([leaving(evening, 510)])?.band).toBe(
      "Seats usually free",
    );
  });

  it("uses the hour a long ride has reached, not the hour it left", () => {
    // Reach the last stretch at 09:50 instead of 08:34.
    const slow = summarise([{ ...morning, viaDepartureMins: [550, 590] }]);
    expect(slow?.hop).toMatchObject({ from: "Mile End", passengers: 560 });
  });

  it("uses the time the train really leaves each stop", () => {
    const line = "District line";
    const hops = { "A > B": [20, 20], "B > C": [30, 30], "C > D": [90, 40] };
    const stops = ["A", "B", "C", "D"];
    const leave = (viaDepartureMins: number[]) =>
      summariseCrowding(
        { legs: [{ ...ride("tube", line, stops, 1052, 16), viaDepartureMins }] },
        { times: [1050, 1080], lines: { [line]: hops } },
      )?.hop;
    // The 17:30 figures end at 17:45. Stops spread evenly over the ride would
    // put the train at C by 17:43, and so in the wrong half hour.
    expect(leave([1060, 1066])).toMatchObject({ from: "C", passengers: 400 });
    expect(leave([1054, 1065])).toMatchObject({ from: "C", passengers: 900 });
  });

  it.each([
    ["Central line", 20, "Seats usually free"],
    ["Central line", 21, "Standing likely"],
    ["Central line", 42, "Standing likely"],
    ["Central line", 43, "Busy"],
    ["Central line", 58, "Busy"],
    ["Central line", 59, "Very busy"],
    ["Central line", 73, "Very busy"],
    ["Central line", 74, "Packed"],
    // Exactly a quarter of the 200 seats are free.
    ["Northern line", 15, "Standing likely"],
  ])("calls a %s train with %i0 people '%s'", (line, tens, band) => {
    const leg = ride("tube", `${line} to B`, ["A", "B"], 510);
    const lines = { [line]: { "A > B": [tens] } };
    expect(summariseCrowding({ legs: [leg] }, { times: [510], lines })?.band).toBe(
      band,
    );
  });

  it("shares figures between Circle and Hammersmith & City trains", () => {
    const stops = ["King's Cross St. Pancras", "Farringdon"].map(
      (name) => `${name} (Circle, Hammersmith & City, Metropolitan)`,
    );
    const [circle, city] = ["Circle line", "Hammersmith & City line"].map((line) =>
      summarise([ride("tube", `${line} to Barking`, stops, 510, 4)]),
    );
    expect(circle?.hop).toBeDefined();
    expect(circle).toEqual(city);
  });

  it("never lets a covered part stand for the whole trip", () => {
    expect(summarise([bus, train, morning])?.gaps).toBe(
      "Bus and Greater Anglia parts not known",
    );
    // The high-speed trains are Southeastern's too.
    const fast = { ...train, routeName: "Southeastern High Speed to St Pancras" };
    expect(summarise([fast, morning])?.gaps).toBe("Southeastern part not known");
    expect(summarise([train])).toEqual({ band: "Not known", gaps: "" });
    // One unknown stretch could be the fullest, so leave out the whole ride.
    const stops = [...CENTRAL, "Atlantis (Central)"];
    const unknown = ride("tube", "Central line to Atlantis", stops, 510);
    expect(summarise([unknown, morning])?.gaps).toBe("Central line part not known");
    const weaver = ride("overground", "Weaver to Chingford", ["A", "B"], 510);
    expect(summarise([weaver, morning])?.gaps).toBe("Weaver line part not known");
    // Without the real train, its stops and times would be guesses.
    const guessed = { ...morning, viaDepartureMins: undefined };
    expect(summarise([guessed])?.band).toBe("Not known");
    expect(summarise([leaving(morning, 750)])?.band).toBe("Not known");
  });

  it("shows the busier of two commutes and what is missing from each", () => {
    const quiet = leaving(morning, 590);
    expect(summarise([quiet], [morning])?.band).toBe("B: Very busy");
    expect(summarise([morning], [quiet])?.band).toBe("A: Very busy");
    expect(summarise([train], [morning])).toMatchObject({
      band: "B: Very busy",
      gaps: "A: Greater Anglia part not known",
    });
    expect(summarise([train, morning], [train])?.gaps).toBe(
      "Greater Anglia part not known for A or B",
    );
    expect(summarise([walk], [morning])).toMatchObject({
      band: "B: Very busy",
      gaps: "",
    });
  });

  it("has nothing to say when nobody rides", () => {
    expect(summarise([])).toBeNull();
    expect(summarise([walk], [])).toBeNull();
  });
});

describe("crowding in the panels", () => {
  afterEach(() => {
    vi.doUnmock("../src/ui/crowding.json");
    vi.resetModules();
  });

  /** Load the module afresh, with a stand-in for the figures' download. */
  async function loadWith(download: () => object) {
    vi.resetModules();
    vi.doMock("../src/ui/crowding.json", download);
    const { describeCrowding, withSummary } = await import("../src/ui/crowding");
    const { TrainFacts } = await import("../src/ui/areaDetails/trainFacts");
    return (...legs: RouteLeg[]) => {
      const cell = { textContent: "\u2026" };
      withSummary(explanation(legs), (summary) => {
        const { value, sub = "" } = describeCrowding(summary);
        cell.textContent = value + sub;
      });
      const details = explanation(legs);
      const makeFacts = () =>
        createElement(TrainFacts, {
          view: { details, trainFrequency: null } as AreaDetailsView,
        });
      const { root, draw } = renderElement(makeFacts());
      const line = root.querySelector('[data-train-fact="crowding"]')!;
      return { cell, line, redraw: () => draw(makeFacts()) };
    };
  }

  /** Open a comparison of one area, with a stand-in for the download. */
  async function loadPanel(download: () => object) {
    vi.resetModules();
    vi.doMock("../src/ui/crowding.json", download);
    const { createComparisonPanel } = await import("../src/ui/comparison/panel");
    const root = document.createElement("aside");
    const panel = createComparisonPanel(root, {
      onSelectHex: vi.fn(),
      onRemoveHex: vi.fn(),
      onClearAll: vi.fn(),
      onToggleOpen: vi.fn(),
    });
    const open = (first: HexExplanation) => {
      const show = (exp = first) =>
        panel.update({
          comparedHexIds: ["area"],
          comparedExplanations: { area: exp },
          cells: [],
          open: true,
          activeMode: "scheduled",
          trip: "morning",
          rentBedrooms: "1bed",
          engineSource: "wasm",
        } as unknown as ComparisonPanelViewState);
      show();
      const cell = () =>
        root.querySelector('[data-metric="crowding"] td')!.textContent;
      return { cell, show };
    };
    return { open };
  }

  it("downloads the figures only for a ride that could have any", async () => {
    const download = vi.fn(() => ({ default: figures }));
    const show = await loadWith(download);
    const dlr = ride("dlr", "DLR to Bank", ["Limehouse", "Bank"], 510);
    for (const legs of [[train], [bus, walk], [dlr]]) {
      const { cell, line } = show(...legs);
      expect(cell.textContent).toBe("Not known");
      expect(line.textContent).toBe("How busyNot known");
    }
    expect(show(walk).cell.textContent).toBe("No trains");
    // Let any download start before checking that none did.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(download).not.toHaveBeenCalled();

    const { cell } = show(train, morning);
    await vi.waitFor(() => expect(cell.textContent).toContain("Very busy"));
    expect(download).toHaveBeenCalledOnce();
  });

  it("says 'Not known' when the download fails", async () => {
    const show = await loadWith(() => {
      throw new Error("Offline");
    });
    const { cell, line } = show(morning);
    expect(cell.textContent).toBe("\u2026");
    await vi.waitFor(() => {
      expect(cell.textContent).toBe("Not known");
      expect(line.textContent).toBe("How busyNot known");
    });
  });

  it("downloads the figures again on a redraw if the first try failed", async () => {
    let online = false;
    const { open } = await loadPanel(() => {
      if (!online) throw new Error("Offline");
      return { default: figures };
    });
    const { cell, show } = open(explanation([morning]));
    expect(cell()).toBe("\u2026");
    await vi.waitFor(() => expect(cell()).toBe("Not known"));
    online = true;
    show();
    await vi.waitFor(() => expect(cell()).toContain("Very busy"));
  });

  it("tries again in the area details too", async () => {
    let online = false;
    const show = await loadWith(() => {
      if (!online) throw new Error("Offline");
      return { default: figures };
    });
    const { line, redraw } = show(morning);
    await vi.waitFor(() => expect(line.textContent).toContain("Not known"));
    online = true;
    redraw();
    await vi.waitFor(() => expect(line.textContent).toContain("Very busy"));
  });

  it("drops the old answer when the route changes", async () => {
    const { open } = await loadPanel(() => {
      throw new Error("Offline");
    });
    const { cell, show } = open(explanation([morning]));
    await vi.waitFor(() => expect(cell()).toBe("Not known"));
    show(explanation([leaving(morning, 600)]));
    expect(cell()).toBe("\u2026");
    await vi.waitFor(() => expect(cell()).toBe("Not known"));
  });

  it("says 'fewer than 10 people' for a nearly empty train", async () => {
    const quiet = { ...figures.lines["Central line"], "Leyton > Stratford": [0] };
    const lines = { "Central line": quiet };
    const show = await loadWith(() => ({ default: { ...figures, lines } }));
    const leg = ride("tube", "Central line to Bank", ["Leyton", "Stratford"], 510);
    const { cell, line } = show(leg);
    await vi.waitFor(() => {
      expect(cell.textContent).toContain("Stratford, fewer than 10 people, 272");
      expect(line.textContent).toContain(
        "Stratford, fewer than 10 people on a train with 272 seats.",
      );
    });
  });

  it("names the place, a rounded load and the seats", async () => {
    const show = await loadWith(() => ({ default: figures }));
    const { line } = show(train, morning);
    await vi.waitFor(() =>
      expect(line.textContent).toMatch(
        /^How busyVery busyBetween Bethnal Green and Liverpool Street, about \d+0 people on a train with 272 seats\. Greater Anglia part not known\.$/,
      ),
    );
    expect(show(train).line.textContent).toBe("How busyNot known");
  });

  it("describes a comparison cell", async () => {
    const describeCell = (legs: RouteLeg[]) =>
      new Promise((resolve) => {
        withSummary(explanation(legs), (summary) =>
          resolve(describeCrowding(summary)),
        );
      });
    expect(await describeCell([morning])).toEqual({
      value: "Very busy",
      sub: expect.stringMatching(
        /^Bethnal Green to Liverpool Street, about \d+0 people, 272 seats$/,
      ),
    });
    expect(await describeCell([])).toEqual({
      value: "No trains",
      isMuted: true,
    });
  });
});

it("uses station names that the fare zones know too", () => {
  const stations = Object.values(shipped.lines).flatMap((hops) =>
    Object.keys(hops).flatMap((hop) => hop.split(" > ")),
  );
  expect([...new Set(stations.filter((name) => !getHomeZone(name)))]).toEqual([]);
});

it("names the year of the figures in the note", () => {
  expect(crowdingNote).toContain(`autumn ${shipped.year}`);
});
