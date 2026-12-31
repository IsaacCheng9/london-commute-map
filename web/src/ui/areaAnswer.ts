/** Answer first: say how long an area takes, what it costs and if it fits. */
import type { AreaDetailsView } from "../app/areaDetails";
import { MAX_RENT_UNCAPPED_GBP } from "../map/hexLayer";
import {
  formatRentBedroomShortLabel,
  getModeMinutes,
  getRentForBand,
  isHomebound,
  type HexExplanation,
} from "../worker/types";
import {
  formatMonthlyGbp,
  type MonthlyTotal,
  type TravelCost,
} from "./monthlyCost";
import { make } from "./redraw";

/** The limits that someone set, to check the open area against. */
export interface AnswerLimits {
  readonly maxCutoffMins: number;
  readonly maxRentGbp: number;
  /** False if the map greys the area out for crime, cost, schools or air. */
  readonly fitsOthers: boolean;
  /** True while the figures behind those other limits are on their way. */
  readonly pending: boolean;
}

/** What an area costs a month, with null for each part that is not known. */
export interface AreaCosts {
  readonly rent: number | null;
  readonly monthlyTax: number | null;
  readonly travel: TravelCost;
  readonly total: MonthlyTotal | null;
}

/** Say which kind of day a time allows for. */
const DAYS = {
  scheduled: "with no delays",
  p50: "on a typical day",
  p90: "on a bad day",
};

const LISTS = {
  and: new Intl.ListFormat("en-GB"),
  or: new Intl.ListFormat("en-GB", { type: "disjunction" }),
};

/** Say if the times include a car or a bicycle, as fewer people have one. */
function describeAccess({ accessMode, legs }: HexExplanation): string {
  if (accessMode === "drive" || accessMode === "cycle") {
    if (legs.some(({ mode }) => mode)) return `, including the ${accessMode}`;
    return accessMode === "drive" ? ", by car" : ", by bike";
  }
  return "";
}

/** Say how long the commute takes on each kind of day that matters here. */
function drawCommute(view: AreaDetailsView): HTMLElement {
  const { details, mode, trip, pinA, pinB } = view;
  const { scheduledMins, p50Mins, p90Mins } = details;
  const homebound = isHomebound(trip);
  const line = make("p", "area-answer__commute");
  const way = homebound ? "home from" : "to";
  if (scheduledMins === null) {
    const place = pinB ? "both workplaces" : pinA.label;
    line.append(`No route ${way} ${place} with these settings.`);
    return line;
  }
  const where = pinB
    ? `for the longer of your two commutes${homebound ? " home" : ""}`
    : `${way} ${pinA.label}`;
  // Leave out the timetable, unless it is chosen or the only time there is.
  const times = [
    ...(mode === "scheduled" || p50Mins === null
      ? [[scheduledMins, DAYS.scheduled] as const]
      : []),
    ...(p50Mins === null ? [] : [[p50Mins, DAYS.p50] as const]),
    ...(p90Mins === null ? [] : [[p90Mins, DAYS.p90] as const]),
  ];
  const daysByTime = new Map<number, string[]>();
  for (const [mins, day] of times) {
    daysByTime.set(mins, [...(daysByTime.get(mins) ?? []), day]);
  }
  [...daysByTime].forEach(([mins, days], i) => {
    const time = make("strong", "", `${mins} min`);
    const when = LISTS.and.format(days);
    line.append(i ? ", " : "", time, i ? ` ${when}` : ` ${where} ${when}`);
  });
  line.append(`${describeAccess(details)}.`);
  // Only the chosen kind of day is checked for this, on either commute.
  if (details.needsDrive && details.accessMode !== "drive") {
    const what = pinB ? "At least one of your commutes" : "This";
    line.append(` ${what} needs a drive to another station ${DAYS[mode]}.`);
  } else if (
    details.accessMode !== "drive" &&
    [details.pinAAccessMode, details.pinBAccessMode].includes("drive")
  ) {
    // The monthly cost covers its parking.
    line.append(" Your other commute includes a drive.");
  }
  if (p90Mins === null) {
    const days = p50Mins === null ? "Typical and bad days are" : "A bad day is";
    line.append(` ${days} too late to time.`);
  }
  return line;
}

/** Say what a month costs, and what that covers. */
function drawCost(
  { details, rentBedrooms, pinB }: AreaDetailsView,
  { rent, monthlyTax, travel, total }: AreaCosts,
): HTMLElement {
  const className = "area-answer__cost";
  if (details.loading) {
    return make("p", `${className} loading-mark`, "Loading\u2026");
  }
  const home =
    rentBedrooms === "all"
      ? "a typical home"
      : `a ${formatRentBedroomShortLabel(rentBedrooms)}`;
  const parts = [
    [rent, home, "rent"],
    [monthlyTax, "council tax", "council tax"],
    [travel.gbp, `travel${pinB ? " to both workplaces" : ""}`, "travel"],
  ] as const;
  const unknown = parts.filter(([gbp]) => gbp === null).map((part) => part[2]);
  const missing =
    unknown.length > 0 && `no ${LISTS.or.format(unknown)} figure`;
  if (!total) return make("p", className, `No monthly total, as there is ${missing}.`);
  const known = parts.filter(([gbp]) => gbp !== null).map((part) => part[1]);
  const gbp = formatMonthlyGbp(total.gbp, travel.upTo).replace("/mo", " a month");
  return make(
    "p",
    className,
    make("strong", "", gbp),
    ` for ${LISTS.and.format(known)}${missing ? `, with ${missing}` : ""}.`,
  );
}

/** Say whether the area meets the limits, or by how much it misses them. */
function drawLimits(view: AreaDetailsView): HTMLElement | null {
  const { details, mode, rentBedrooms, limits } = view;
  const { maxCutoffMins, maxRentGbp, fitsOthers, pending } = limits;
  const className = "area-answer__limits";
  // Hold the space, as nothing is within a limit until its figures arrive.
  if (details.loading || pending) return make("p", className, "\u00a0");
  const mins = getModeMinutes(details, mode);
  const rent = getRentForBand(details, rentBedrooms);
  const hasRentLimit = maxRentGbp < MAX_RENT_UNCAPPED_GBP;
  const [rentLimit, extraRent] = [maxRentGbp, rent - maxRentGbp].map(
    (gbp) => `\u00a3${gbp.toLocaleString("en-GB")}`,
  );
  const commuteLimit = `your ${maxCutoffMins} min limit ${DAYS[mode]}`;
  const misses = [
    mins !== null &&
      mins > maxCutoffMins &&
      `${mins - maxCutoffMins} min over ${commuteLimit}.`,
    hasRentLimit &&
      (!(rent > 0)
        ? `No rent figure to check against your ${rentLimit} limit.`
        : rent > maxRentGbp && `${extraRent} over your ${rentLimit} rent limit.`),
    // An area out of reach is grey for that reason instead.
    mins !== null && !fitsOthers && "Greyed out on the map by your other limits.",
  ].filter(Boolean);
  if (misses.length > 0) {
    return make("p", `${className} is-missed`, misses.join(" "));
  }
  // The lines above already say when there is no time to check.
  if (mins === null) return null;
  const rentToo = hasRentLimit ? `, and your ${rentLimit} rent limit` : "";
  return make("p", `${className} is-met`, `Within ${commuteLimit}${rentToo}.`);
}

/** Put the main facts about an area in words, above all of its figures. */
export const drawAnswer = (view: AreaDetailsView, costs: AreaCosts): HTMLElement =>
  make(
    "section",
    "area-answer",
    drawCommute(view),
    drawCost(view, costs),
    drawLimits(view),
  );
