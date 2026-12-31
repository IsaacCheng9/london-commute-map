// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { TflCheck } from "../src/ui/areaDetails/journey";
import {
  describeTflCheck,
  nextTypicalDay,
  type ShownJourney,
} from "../src/ui/tflJourneyLink";
import type { RouteLeg } from "../src/worker/types";
import { renderElement } from "./renderElement";

const HOME = [-0.20704, 51.80101] as const;
const WGC = [-0.2041, 51.8011] as const;
const KINGS_CROSS = [-0.1238, 51.5308] as const;
const NOW = new Date("2026-12-31T12:00:00Z");

const leg = (fromCoords?: RouteLeg["fromCoords"], toCoords = fromCoords): RouteLeg => ({
  routeName: "Great Northern",
  mode: "national_rail",
  fromStop: "A",
  toStop: "B",
  durationMins: 25,
  cancelRatePct: 1,
  p90DelayMins: 5,
  ...(fromCoords ? { fromCoords } : {}),
  ...(toCoords ? { toCoords } : {}),
});

const shown = (changes: Partial<ShownJourney> = {}): ShownJourney => ({
  pin: { lng: KINGS_CROSS[0], lat: KINGS_CROSS[1], label: "King's Cross" },
  homebound: false,
  mins: 540,
  homeCoords: HOME,
  stationName: "Welwyn Garden City",
  accessMode: "walk",
  directWalkMins: undefined,
  legs: [leg(WGC, KINGS_CROSS)],
  ...changes,
});

/** Draw the link that ends a journey's steps. */
const drawCheck = (changes: Partial<ShownJourney> = {}) =>
  renderElement(createElement(TflCheck, { journey: shown(changes) })).root;

const urlFor = (changes: Partial<ShownJourney> = {}) =>
  describeTflCheck(shown(changes), NOW)!.href;

describe("nextTypicalDay", () => {
  it.each([
    ["a Monday", "2027-01-18T12:00:00Z", "20270119"],
    ["a Tuesday", "2027-01-19T12:00:00Z", "20270120"],
    ["a Thursday", "2027-01-21T12:00:00Z", "20270126"],
    ["a Friday", "2027-01-22T12:00:00Z", "20270126"],
    ["a Saturday", "2027-01-23T12:00:00Z", "20270126"],
    ["a Sunday", "2027-01-24T12:00:00Z", "20270126"],
    ["Good Friday", "2027-03-26T12:00:00Z", "20270330"],
    ["a bank holiday Monday", "2027-03-29T12:00:00Z", "20270330"],
    ["the day before Christmas Eve", "2026-12-23T12:00:00Z", "20270105"],
    ["the week of 28 December 2027, a substitute day", "2027-12-26T12:00:00Z", "20280104"],
    ["New Year's Eve", "2026-12-31T12:00:00Z", "20270105"],
    ["New Year's Eve on a Monday", "2029-12-31T12:00:00Z", "20300102"],
  ])("follows %s with an ordinary day", (_, now, expected) => {
    expect(nextTypicalDay(new Date(now))).toBe(expected);
  });

  it("goes by the date in London, not in UTC", () => {
    // Already Wednesday in London, but still Tuesday in UTC.
    expect(nextTypicalDay(new Date("2027-06-15T23:30:00Z"))).toBe("20270617");
    expect(nextTypicalDay(new Date("2027-06-15T22:30:00Z"))).toBe("20270616");
    // Winter time is the same as UTC.
    expect(nextTypicalDay(new Date("2027-01-19T23:30:00Z"))).toBe("20270120");
  });
});

describe("TfL journey link", () => {
  it("goes from the area to work in the morning", () => {
    expect(urlFor()).toBe(
      "https://tfl.gov.uk/plan-a-journey/results?IsAsync=true&JpType=publictransport&Date=20270105&Time=0900&TimeIs=arriving&InputFrom=51.8010,-0.2070&InputTo=51.5308,-0.1238",
    );
  });

  it("goes from work to the area in the evening", () => {
    expect(urlFor({ homebound: true, mins: 1050 })).toBe(
      "https://tfl.gov.uk/plan-a-journey/results?IsAsync=true&JpType=publictransport&Date=20270105&Time=1730&TimeIs=departing&InputFrom=51.5308,-0.1238&InputTo=51.8010,-0.2070",
    );
  });

  it.each(["drive", "cycle"] as const)(
    "starts or ends at the station with %s, and says so",
    (accessMode) => {
      const station = { accessMode, stationName: "Welwyn North" };
      const legs = [leg(WGC, HOME), leg(HOME, KINGS_CROSS)];
      const morning = describeTflCheck(shown({ ...station, legs }), NOW)!;
      expect(morning.href).toContain("&InputFrom=51.8011,-0.2041&");
      expect(morning.note).toBe(
        `Starts at Welwyn North, leaving out your ${accessMode}.`,
      );
      const evening = describeTflCheck(
        shown({
          ...station,
          homebound: true,
          legs: [leg(KINGS_CROSS, HOME), leg(HOME, WGC)],
        }),
        NOW,
      )!;
      expect(evening.href).toMatch(/&InputTo=51\.8011,-0\.2041$/);
      expect(evening.note).toBe(
        `Ends at Welwyn North, leaving out your ${accessMode}.`,
      );
    },
  );

  it("leaves out a walk to an office it can't place, and its minutes", () => {
    const pin = { ...shown().pin, hubId: "kings-cross", officeWalkMins: 8 };
    const morning = describeTflCheck(shown({ pin }), NOW)!;
    expect(morning.href).toContain("&Time=0852&TimeIs=arriving&");
    expect(morning.note).toBe(
      "Leaves out your 8 min walk to your office from King's Cross.",
    );
    const evening = describeTflCheck(
      shown({ pin, homebound: true, mins: 1050 }),
      NOW,
    )!;
    expect(evening.href).toContain("&Time=1738&TimeIs=departing&");
    expect(evening.note).toBe(
      "Leaves out your 8 min walk from your office to King's Cross.",
    );
    expect(describeTflCheck(shown(), NOW)!.note).toBe("");
  });

  it("is left out without a journey, a start or a need for transport", () => {
    expect(drawCheck({ legs: [] }).childNodes).toHaveLength(0);
    expect(drawCheck({ directWalkMins: 24 }).childNodes).toHaveLength(0);
    expect(drawCheck({ homeCoords: undefined }).childNodes).toHaveLength(0);
    expect(drawCheck({ accessMode: "drive", legs: [leg()] }).childNodes).toHaveLength(0);
  });

  it("opens in a new tab and tells TfL nothing about the page", () => {
    const link = drawCheck().querySelector("a")!;
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noopener noreferrer");
    expect(link.textContent).toBe("Check this journey on TfL to King's Cross");
    expect([...new URL(link.href).searchParams.keys()]).toEqual([
      "IsAsync",
      "JpType",
      "Date",
      "Time",
      "TimeIs",
      "InputFrom",
      "InputTo",
    ]);
  });
});
