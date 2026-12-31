import { describe, expect, it } from "vitest";
import { getRouteTravelCost, type RouteCostOptions } from "../src/ui/monthlyCost";
import { describeNormalRoute } from "../src/ui/normalRoute";
import { HIGH_SPEED_SHIFT } from "../src/worker/highSpeed";
import { hasTripsInWindow } from "../src/worker/routeStops";
import type { HexExplanation, RouteLeg } from "../src/worker/types";
import { readGoldenTimetable } from "./goldenTimetable";

const ST_PANCRAS = "King's Cross St. Pancras";
const STRATFORD = "Stratford International";

function ride(
  fromStop: string,
  toStop: string,
  viaStops: readonly string[] = [],
  mode: RouteLeg["mode"] = "national_rail",
): RouteLeg {
  return {
    mode,
    routeName:
      mode === "tube" ? "Victoria line" : `Southeastern High Speed to ${toStop}`,
    fromStop,
    toStop,
    viaStops,
    durationMins: 10,
    cancelRatePct: 1,
    p90DelayMins: 2,
  };
}

const highSpeed = ride(STRATFORD, ST_PANCRAS);
const tube = ride(ST_PANCRAS, "Oxford Circus", ["Euston", "Warren Street"], "tube");
const price = (legs: readonly RouteLeg[], options?: RouteCostOptions) =>
  getRouteTravelCost(legs, 5, { officeDays: 1, ...options });
const LATE = { morningArriveMins: 11 * 60, eveningDepartMins: 20 * 60 };

describe("high-speed fares", () => {
  it("never caps them or covers them with a Travelcard", () => {
    // 2 x 7.40 a day for 52 weeks is 769.60, or 64.13 a month.
    expect(price([highSpeed])).toEqual({
      gbp: 64.13,
      upTo: undefined,
      note: "High-speed train, \u00a314.80 a day, not capped",
    });
    expect(price([highSpeed], { officeDays: 5 })).toEqual({
      gbp: 320.67,
      upTo: true,
      note: "High-speed train, \u00a314.80 a day, not capped. A season ticket may cost less",
    });
    const home = ride(ST_PANCRAS, STRATFORD);
    expect(price([home], { homebound: true }).gbp).toBe(64.13);
  });

  it.each([
    ["none", LATE, 44.2],
    // 3.35 each way off-peak, but the full fare at peak times.
    ["anytime", LATE, 29.03],
    ["anytime", undefined, 64.13],
    ["senior", undefined, 64.13],
    // 4.90 each way.
    ["disabled", undefined, 42.47],
  ] as const)("prices railcard %s at %o", (railcard, times, gbp) => {
    expect(price([highSpeed], { railcard, times }).gbp).toBe(gbp);
  });

  it("adds a separate fare for the rest of the trip", () => {
    // 2 x (7.40 + 3.10) a day is over the 8.90 daily cap for Zones 1-2.
    expect(price([highSpeed, tube])).toEqual({
      gbp: 91,
      upTo: undefined,
      note: "High-speed train, \u00a314.80 a day, not capped. Pay as you go, Zone 1",
    });
    expect(price([highSpeed, tube]).gbp).toBeCloseTo(
      price([highSpeed]).gbp! + price([tube]).gbp!,
      1,
    );
  });

  it("charges each train by when it leaves", () => {
    // The Tube ride before work starts at 09:35, but the train is at 09:25.
    const times = { morningArriveMins: 9 * 60 + 45, eveningDepartMins: 20 * 60 };
    // 7.40 + 5.10 + 3.00 + 3.00 a day.
    expect(price([highSpeed, tube], { times }).gbp).toBe(80.17);
  });

  it.each([
    ["Ebbsfleet International", ST_PANCRAS, [STRATFORD], "Ebbsfleet International"],
    ["Gravesend", STRATFORD, ["Ebbsfleet International"], "Gravesend"],
    ["Rochester", "Gravesend", ["Strood"], "Rochester"],
  ])("gives no price from %s to %s", (from, to, via, closed) => {
    const none = {
      gbp: null,
      note: `Fare not known, as ${closed} has no contactless`,
    };
    expect(price([ride(from, to, via)])).toEqual(none);
    expect(price([ride(from, to, via), tube])).toEqual(none);
  });
});

describe("the route without high-speed trains", () => {
  const explain = (legs?: readonly RouteLeg[]) =>
    ({
      normalRoute: legs && { mins: 33, legs, walkMins: 5 },
    }) as unknown as HexExplanation;

  it("gives its time and price", () => {
    const describeRoute = (legs?: readonly RouteLeg[]) =>
      describeNormalRoute(explain(legs), false, { officeDays: 5 });
    expect(describeRoute([tube])).toBe(
      "Without high-speed trains: 33 min, travel \u00a3134.33/mo",
    );
    expect(describeRoute([ride("Gravesend", "Rochester")])).toBe(
      "Without high-speed trains: 33 min, no travel price",
    );
    expect(describeRoute([highSpeed])).toBe(
      "Without high-speed trains: 33 min, travel up to \u00a3320.67/mo",
    );
    expect(describeRoute()).toBeNull();
  });

  const describeWays = (
    shown: Partial<HexExplanation>,
    normal: Partial<HexExplanation>,
    { two = true, homebound = false } = {},
  ) => {
    const { normalRoute } = explain([tube]);
    const details = {
      ...shown,
      normalRoute: { ...normalRoute, pinBLegs: [tube], ...normal },
    } as HexExplanation;
    return describeNormalRoute(details, two, { officeDays: 5, homebound });
  };

  it.each([
    ["walk", "drive", true],
    ["drive", "drive", false],
    ["drive", "walk", false],
    ["walk", "walk", false],
  ] as const)("says if it drives where the route shown doesn't (%s, then %s)", (shown, normal, says) => {
    for (const pin of ["pinAAccessMode", "pinBAccessMode"] as const) {
      const line = describeWays({ [pin]: shown }, { [pin]: normal });
      expect(line?.includes("driving")).toBe(says);
    }
  });

  it("says which journey drives, and at which end", () => {
    const [a, b] = [{ pinAAccessMode: "drive" }, { pinBAccessMode: "drive" }] as const;
    expect(describeWays({}, a, { two: false })).toContain(
      "33 min, driving to the station, travel",
    );
    expect(describeWays({}, a)).toContain("driving to the station for workplace A, ");
    expect(describeWays({}, b)).toContain("driving to the station for workplace B, ");
    expect(describeWays(a, { ...a, ...b })).toContain("for workplace B, ");
    expect(describeWays({}, { ...a, ...b }, { homebound: true })).toContain(
      "driving from the station for both workplaces, ",
    );
  });
});

it("finds high-speed trains by the masks above every window", async () => {
  const hasHighSpeed = async (masks?: readonly [number, number]) =>
    hasTripsInWindow(await readGoldenTimetable(masks), 0xff << HIGH_SPEED_SHIFT);
  expect(await hasHighSpeed()).toBe(false);
  expect(await hasHighSpeed([15, 15])).toBe(false);
  expect(await hasHighSpeed([1, 16])).toBe(true);
  expect(await hasHighSpeed([1, 128])).toBe(true);
});
