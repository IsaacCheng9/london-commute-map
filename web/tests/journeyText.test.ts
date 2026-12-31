import { describe, expect, it } from "vitest";
import { describeStops, nameRoute } from "../src/ui/areaDetails/journeyText";
import type { RouteLeg } from "../src/worker/types";
import { splitStop } from "../src/worker/services";

const leg = (
  mode: RouteLeg["mode"],
  routeName: string,
  fromStop = "",
  toStop = "",
): RouteLeg => ({
  ...{ mode, routeName, fromStop, toStop },
  ...{ durationMins: 5, cancelRatePct: 0, p90DelayMins: 0 },
});

describe("the words of a journey", () => {
  it.each([
    ["Surbiton", "Surbiton", undefined],
    ["Waterloo (Northern)", "Waterloo", "Northern"],
    ["Kensington (Olympia) (Mildmay)", "Kensington (Olympia)", "Mildmay"],
    ["Alexandra Avenue (HA2) (Bus)", "Alexandra Avenue (HA2)", "Bus"],
    [
      "Hammersmith (H&C and Circle Lines) (Circle, Hammersmith & City)",
      "Hammersmith",
      "Circle, Hammersmith & City",
    ],
  ])("splits what runs at %s from its name", (stop, place, service) => {
    expect(splitStop(stop)).toEqual([place, service]);
  });

  it.each([
    ["bus", "Bus 71", "71"],
    ["elizabeth", "Elizabeth line to Reading", "To Reading"],
    // Nothing would be left of this one.
    ["elizabeth", "Elizabeth line", "Elizabeth line"],
    ["tube", "Northern line to High Barnet", "Northern line to High Barnet"],
    ["national_rail", "Thameslink to Luton", "Thameslink to Luton"],
    [undefined, "Station entry", "Station entry"],
  ] as const)("names a %s route once: %s", (mode, routeName, expected) => {
    expect(nameRoute(leg(mode, routeName))).toBe(expected);
  });

  it.each([
    // The route already says what a ride is on.
    [
      leg("tube", "Northern line", "Waterloo (Northern)", "Euston (Northern)"),
      "Waterloo \u2192 Euston",
    ],
    // The walk to a platform names its line, and the walk out only the station.
    [
      leg(undefined, "Station entry", "Surbiton", "Surbiton (South Western Railway)"),
      "Surbiton (South Western Railway)",
    ],
    [
      leg(undefined, "Station exit", "Euston (Northern)", "Euston"),
      "Euston",
    ],
    // A change within a station names it once.
    [
      leg(undefined, "Transfer walk", "Waterloo (South Western Railway)", "Waterloo (Northern)"),
      "Waterloo: South Western Railway \u2192 Northern",
    ],
    [
      leg(undefined, "Transfer walk", "Euston (Northern)", "Euston (Northern)"),
      "Euston",
    ],
    [
      leg(undefined, "Transfer walk", "Euston (Northern)", "Euston Square (Circle)"),
      "Euston \u2192 Euston Square",
    ],
  ])("says where it goes once", (ride, expected) => {
    expect(describeStops(ride)).toBe(expected);
  });
});
