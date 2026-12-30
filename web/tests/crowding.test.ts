// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  buildCrowdingLine,
  crowdingNote,
  fillCrowdingCell,
  summariseCrowding,
} from "../src/ui/crowding";
import shipped from "../src/ui/crowding.json";
import { getFareZone } from "../src/ui/fareZones";
import type { HexExplanation, RouteLeg, TransitMode } from "../src/worker/types";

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
const walk: RouteLeg = {
  ...ride("bus", "Station exit", ["Stratford (Central)", "Stratford"], 0),
  mode: undefined,
};

// Use real autumn 2025 figures, fixed here so the yearly update can't fail.
const figures = {
  times: [510, 540, 570, 600, 1050, 1410],
  lines: {
    "Central line": {
      "Stratford > Mile End": [50, 49, 41, 30, 21, 8],
      "Mile End > Bethnal Green": [58, 56, 50, 38, 24, 9],
      "Bethnal Green > Liverpool Street": [61, 59, 55, 41, 25, 11],
      "Liverpool Street > Bethnal Green": [14, 12, 10, 9, 57, 32],
      "Bethnal Green > Mile End": [12, 11, 9, 8, 56, 30],
      "Mile End > Stratford": [11, 10, 9, 8, 50, 28],
    },
    "Hammersmith & City line": {
      "King's Cross St. Pancras > Farringdon": [60, 55, 40, 30, 25, 10],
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
    const later = summarise([{ ...morning, departureMins: 590 }]);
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
    expect(summarise([{ ...evening, departureMins: 510 }])?.band).toBe(
      "Seats usually free",
    );
    // Late on Saturday uses that night's figures.
    expect(summarise([{ ...evening, departureMins: 1410 }])?.hop?.passengers).toBe(
      320,
    );
  });

  it("uses the hour a long ride has reached, not the hour it left", () => {
    // Take two hours, so the last stretch starts at 09:50 instead of 08:30.
    const slow = summarise([{ ...morning, durationMins: 120 }]);
    expect(slow?.hop).toMatchObject({ from: "Mile End", passengers: 560 });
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
      "Bus and National Rail parts not known",
    );
    expect(summarise([train])).toEqual({ band: "Not known", gaps: "" });
    // One unknown stretch could be the fullest, so leave out the whole ride.
    const stops = [...CENTRAL, "Atlantis (Central)"];
    const unknown = ride("tube", "Central line to Atlantis", stops, 510);
    expect(summarise([unknown, morning])?.gaps).toBe("Central line part not known");
    const weaver = ride("overground", "Weaver to Chingford", ["A", "B"], 510);
    expect(summarise([weaver, morning])?.gaps).toBe("Weaver line part not known");
    expect(summarise([{ ...morning, viaStops: undefined }])?.band).toBe("Not known");
    expect(summarise([{ ...morning, departureMins: 750 }])?.band).toBe("Not known");
  });

  it("shows the busier of two commutes and what is missing from each", () => {
    const quiet = { ...morning, departureMins: 590 };
    expect(summarise([quiet], [morning])?.band).toBe("B: Very busy");
    expect(summarise([morning], [quiet])?.band).toBe("A: Very busy");
    expect(summarise([train], [morning])).toMatchObject({
      band: "B: Very busy",
      gaps: "A: National Rail part not known",
    });
    expect(summarise([train, morning], [train])?.gaps).toBe(
      "National Rail part not known for A or B",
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
  it("names the place, a rounded load and the seats", async () => {
    const line = buildCrowdingLine(explanation([train, morning])) as HTMLElement;
    await vi.waitFor(() =>
      expect(line.textContent).toMatch(
        /^How busy: Very busy between Bethnal Green and Liverpool Street, about \d+0 people on a train with 272 seats\. National Rail part not known\.$/,
      ),
    );
    expect(buildCrowdingLine(explanation([]))).toBe("");
    const none = buildCrowdingLine(explanation([train])) as HTMLElement;
    expect(none.textContent).toBe("How busy: Not known.");
  });

  it("fills a comparison cell", async () => {
    const cell = document.createElement("td");
    cell.innerHTML = '<span class="comparison-cell__value is-muted">\u2026</span>';
    fillCrowdingCell(cell, explanation([morning]));
    await vi.waitFor(() =>
      expect(cell.innerHTML).toMatch(
        /^<span class="comparison-cell__value">Very busy<\/span><span class="comparison-cell__sub">Bethnal Green to Liverpool Street, about \d+0 people, 272 seats<\/span>$/,
      ),
    );
    const walked = document.createElement("td");
    walked.innerHTML = '<span class="comparison-cell__value">\u2026</span>';
    fillCrowdingCell(walked, explanation([]));
    expect(walked.textContent).toBe("No trains");
  });
});

it("uses station names that the fare zones know too", () => {
  const stations = Object.values(shipped.lines).flatMap((hops) =>
    Object.keys(hops).flatMap((hop) => hop.split(" > ")),
  );
  expect([...new Set(stations.filter((name) => !getFareZone(name)))]).toEqual([]);
});

it("names the year of the figures in the note", () => {
  expect(crowdingNote).toContain(`autumn ${shipped.year}`);
});
