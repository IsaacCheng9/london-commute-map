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
    ["Bus 71", "71", undefined],
    ["Elizabeth line to Reading", "Elizabeth line", "to Reading"],
    ["Elizabeth line", "Elizabeth line", undefined],
    // The timetable leaves out that these are lines.
    ["Mildmay to Stratford", "Mildmay line", "to Stratford"],
    ["Circle line to Edgware Road (Circle Line)", "Circle line", "to Edgware Road"],
    ["DLR to Canary Wharf DLR", "DLR", "to Canary Wharf"],
    ["RB1 to Greenwich Pier", "RB1", "to Greenwich Pier"],
    // The steps keep these apart, though other places count them as one company.
    ["Southeastern High Speed to Dover", "Southeastern High Speed", "to Dover"],
    ["Station entry", "Station entry", undefined],
  ])("splits %s into its line and where it ends", (route, line, towards) => {
    expect(nameRoute(route)).toEqual([line, towards]);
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
