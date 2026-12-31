import {
  formatClockMins,
  type HexExplanation,
  type PinInput,
  type ResolvedAccessMode,
  type RouteLeg,
} from "../worker/types";

type LngLat = readonly [number, number];

export interface TflJourney {
  readonly from: LngLat;
  readonly to: LngLat;
  readonly timeIs: "arriving" | "departing";
  readonly mins: number;
}

/** One workplace's journey, as area details show it. */
export interface ShownJourney {
  readonly pin: PinInput;
  readonly homebound: boolean;
  /** Chosen `Arrive by` or `Leave at`, in minutes past midnight. */
  readonly mins: number;
  readonly homeCoords: HexExplanation["homeCoords"];
  readonly stationName: string | undefined;
  readonly accessMode: ResolvedAccessMode;
  readonly directWalkMins: number | undefined;
  readonly legs: readonly RouteLeg[];
}

// Swedish dates are written as YYYY-MM-DD.
const londonDay = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/London",
});

/**
 * Find the next Tuesday, Wednesday or Thursday after today in London, as
 * YYYYMMDD. The map's timetable is normally for one of those days.
 *
 * In England, their only regular bank holidays fall from 25 December to 1
 * January, substitute days included. Skip that week and Christmas Eve, when
 * trains differ too, rather than keep a list of dates up to date.
 */
export function nextTypicalDay(now: Date): string {
  const day = new Date(londonDay.format(now));
  let isTypical = false;
  while (!isTypical) {
    day.setUTCDate(day.getUTCDate() + 1);
    const weekday = day.getUTCDay();
    const monthDay = day.toISOString().slice(5, 10);
    isTypical =
      weekday >= 2 &&
      weekday <= 4 &&
      monthDay >= "01-02" &&
      monthDay <= "12-23";
  }
  return day.toISOString().slice(0, 10).replaceAll("-", "");
}

/** Build the address of a journey in TfL's planner. */
export function buildTflJourneyUrl(
  { from, to, timeIs, mins }: TflJourney,
  now: Date,
): string {
  // Four decimal places are about 10 m, and TfL wants the latitude first.
  const place = ([lng, lat]: LngLat) => `${lat.toFixed(4)},${lng.toFixed(4)}`;
  const time = formatClockMins(mins).replace(":", "");
  return `https://tfl.gov.uk/plan-a-journey/results?IsAsync=true&JpType=publictransport&Date=${nextTypicalDay(now)}&Time=${time}&TimeIs=${timeIs}&InputFrom=${place(from)}&InputTo=${place(to)}`;
}

/**
 * Choose what to ask TfL's planner for, and say how it differs from the
 * journey shown. Return null if there is no train or bus to check, or if the
 * workplace is close enough to walk to.
 */
export function describeTflCheck(
  journey: ShownJourney,
): { readonly journey: TflJourney; readonly note: string } | null {
  const { pin, homebound, mins, accessMode, legs } = journey;
  if (legs.length === 0 || journey.directWalkMins !== undefined) return null;
  // The planner can only cycle all the way and cannot drive, so compare from
  // the station instead. From home, it would suggest a different journey.
  const usesStation = accessMode !== "walk";
  const home = !usesStation
    ? journey.homeCoords
    : homebound
      ? legs.at(-1)!.toCoords
      : legs[0]!.fromCoords;
  if (!home) return null;
  const work: LngLat = [pin.lng, pin.lat];
  const [from, to] = homebound ? [work, home] : [home, work];
  const notes = [
    usesStation &&
      `${homebound ? "Ends" : "Starts"} at ${journey.stationName}, as TfL can't include your ${accessMode}.`,
    // Only the length of this walk is known, not where the office is.
    pin.officeWalkMins &&
      `Leaves out your ${pin.officeWalkMins} min walk ${homebound ? "from your office to" : "to your office from"} ${pin.label}.`,
  ];
  return {
    journey: { from, to, timeIs: homebound ? "departing" : "arriving", mins },
    note: notes.filter(Boolean).join(" "),
  };
}

/** Build the link that ends a journey's steps, or nothing without one. */
export function buildTflLink(shown: ShownJourney): HTMLElement | string {
  const check = describeTflCheck(shown);
  if (!check) return "";
  const link = document.createElement("a");
  link.className = "home-link";
  link.href = buildTflJourneyUrl(check.journey, new Date());
  link.target = "_blank";
  // Leave out the referrer too, as property links do.
  link.rel = "noopener noreferrer";
  // Tell two workplaces apart when only the link is read out.
  const place = document.createElement("span");
  place.className = "sr-only";
  place.textContent = ` ${shown.homebound ? "from" : "to"} ${shown.pin.label}`;
  link.append("Check this journey", place, " on TfL");
  const root = document.createElement("p");
  root.className = "inspector-disclosure__text tfl-check";
  root.append(link, check.note && ` ${check.note}`);
  return root;
}
