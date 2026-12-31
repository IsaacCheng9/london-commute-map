import {
  formatClockMins,
  type HexExplanation,
  type PinInput,
  type ResolvedAccessMode,
  type RouteLeg,
} from "../worker/types";

type LngLat = readonly [number, number];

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

/**
 * Build the address of a journey in TfL's planner, and say what it leaves out.
 * Return null if there is no train or bus to check, or if the workplace is
 * close enough to walk to.
 */
export function describeTflCheck(
  journey: ShownJourney,
  now: Date,
): { readonly href: string; readonly note: string } | null {
  const { pin, homebound, mins, accessMode, legs } = journey;
  if (legs.length === 0 || journey.directWalkMins !== undefined) return null;
  // Check only the trains and buses after a cycle or drive to a station. From
  // home, the planner could choose another station and so another journey.
  const usesStation = accessMode !== "walk";
  const home = !usesStation
    ? journey.homeCoords
    : homebound
      ? legs.at(-1)!.toCoords
      : legs[0]!.fromCoords;
  if (!home) return null;
  // Four decimal places are about 10 m, and TfL wants the latitude first.
  const place = ([lng, lat]: LngLat) => `${lat.toFixed(4)},${lng.toFixed(4)}`;
  const ends = [place(home), place([pin.lng, pin.lat])];
  const [from, to] = homebound ? ends.reverse() : ends;
  // Only the length of an added office walk is known, not where the office
  // is. Ask for the time at the workplace's station instead.
  const walk = pin.officeWalkMins ?? 0;
  const time = formatClockMins(homebound ? mins + walk : mins - walk);
  const notes = [
    usesStation &&
      `${homebound ? "Ends" : "Starts"} at ${journey.stationName}, leaving out your ${accessMode}.`,
    walk > 0 &&
      `Leaves out your ${walk} min walk ${homebound ? "from your office to" : "to your office from"} ${pin.label}.`,
  ];
  return {
    href: `https://tfl.gov.uk/plan-a-journey/results?IsAsync=true&JpType=publictransport&Date=${nextTypicalDay(now)}&Time=${time.replace(":", "")}&TimeIs=${homebound ? "departing" : "arriving"}&InputFrom=${from}&InputTo=${to}`,
    note: notes.filter(Boolean).join(" "),
  };
}

/** Build the link that ends a journey's steps, or nothing without one. */
export function buildTflLink(shown: ShownJourney): HTMLElement | string {
  const check = describeTflCheck(shown, new Date());
  if (!check) return "";
  const link = document.createElement("a");
  link.className = "home-link";
  link.href = check.href;
  // Ask again for a tab left open, as TfL ignores a day that has passed.
  link.addEventListener("click", () => {
    const day = nextTypicalDay(new Date());
    link.href = link.href.replace(/Date=\d+/, `Date=${day}`);
  });
  link.target = "_blank";
  // Leave out the referrer too, as property links do.
  link.rel = "noopener noreferrer";
  // Tell two workplaces apart when only the link is read out.
  const place = document.createElement("span");
  place.className = "sr-only";
  place.textContent = ` ${shown.homebound ? "from" : "to"} ${shown.pin.label}`;
  link.append("Check this journey on TfL", place);
  const root = document.createElement("p");
  root.className = "inspector-disclosure__text tfl-check";
  root.append(link, check.note && ` ${check.note}`);
  return root;
}
