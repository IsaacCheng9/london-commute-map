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
    [
      "Hammersmith (District and Piccadilly) (District, Piccadilly)",
      "Hammersmith",
      "District, Piccadilly",
    ],
    ["Bank DLR (DLR)", "Bank", "DLR"],
    [
      "Poplar Recreation Ground / DLR (Bus)",
      "Poplar Recreation Ground / DLR",
      "Bus",
    ],
    ["Shepherd's Bush (Central Line) (Bus)", "Shepherd's Bush", "Bus"],
  ])("splits what runs at %s from its name", (stop, place, service) => {
    expect(splitStop(stop)).toEqual([place, service]);
  });

  it.each([
    ["bus", "Bus 71", "71"],
    ["elizabeth", "Elizabeth line to Reading", "To Reading"],
    // Nothing would be left of this one.
    ["elizabeth", "Elizabeth line", "Elizabeth line"],
    ["tube", "Northern line to High Barnet", "Northern line to High Barnet"],
    [
      "tube",
      "Circle line to Edgware Road (Circle Line)",
      "Circle line to Edgware Road",
    ],
    ["dlr", "DLR to Canary Wharf DLR", "To Canary Wharf"],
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
    // A ride has two ends, even if they share a name.
    [
      leg("bus", "Bus 71", "Bridge Street (Bus)", "Bridge Street (Bus)"),
      "Bridge Street \u2192 Bridge Street",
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
    [
      leg(
        undefined,
        "Station entry",
        "Hammersmith (H&C and Circle Lines)",
        "Hammersmith (H&C and Circle Lines) (Circle, Hammersmith & City)",
      ),
      "Hammersmith (Circle, Hammersmith & City)",
    ],
    // Two stations can share a name.
    [
      leg(undefined, "Transfer walk", "Canary Wharf (Elizabeth line) (Elizabeth)", "Canary Wharf"),
      "Canary Wharf (Elizabeth) \u2192 Canary Wharf",
    ],
    [
      leg(undefined, "Transfer walk", "Canary Wharf", "Canary Wharf (Elizabeth line) (Elizabeth)"),
      "Canary Wharf \u2192 Canary Wharf (Elizabeth)",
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
