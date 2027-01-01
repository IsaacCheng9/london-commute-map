/** Say how long an area takes, what it costs and if it fits, in sentences. */
import type { AreaDetailsView } from "../../app/areaDetails";
import { MAX_RENT_UNCAPPED_GBP } from "../../map/hexLayer";
import { ADDING_BUSES } from "../../state/appState";
import {
  formatRentBedroomShortLabel,
  getModeMinutes,
  getRentForBand,
  isHomebound,
  type HexExplanation,
} from "../../worker/types";
import { formatMonthlyGbp } from "../monthlyCost";
import type { AreaCosts } from "./figures";

/** The limits that someone set, to check the open area against. */
export interface AnswerLimits {
  readonly maxCutoffMins: number;
  readonly maxRentGbp: number;
  /** Undefined without a total limit, or if this map has no totals. */
  readonly maxTotalGbp?: number;
  /** False if the map fades the area for crime, schools or air. */
  readonly fitsOthers: boolean;
  /** True while the figures behind those other limits are on their way. */
  readonly pending: boolean;
  /** True while the area's times may still change. */
  readonly addingBuses?: boolean;
}

/** Some words of a sentence, which are bold if they are its main figure. */
export type Words = string | { readonly bold: string };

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
export function describeCommute(view: AreaDetailsView): readonly Words[] {
  const { details, mode, trip, pinA, pinB } = view;
  const { scheduledMins, p50Mins, p90Mins } = details;
  const homebound = isHomebound(trip);
  const way = homebound ? "home from" : "to";
  if (scheduledMins === null) {
    const place = pinB ? "both workplaces" : pinA.label;
    return [`No route ${way} ${place} with these settings.`];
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
  const words: Words[] = [...daysByTime].flatMap(([mins, days], i) => {
    const when = LISTS.and.format(days);
    const time = { bold: `${mins} min` };
    return i ? [", ", time, ` ${when}`] : [time, ` ${where} ${when}`];
  });
  words.push(`${describeAccess(details)}.`);
  if (
    details.accessMode !== "drive" &&
    [details.pinAAccessMode, details.pinBAccessMode].includes("drive")
  ) {
    // The monthly cost covers its parking.
    words.push(" Your other commute includes a drive.");
  }
  if (p90Mins === null) {
    const days = p50Mins === null ? "Typical and bad days are" : "A bad day is";
    words.push(` ${days} too late to time.`);
  }
  return words;
}

/** Say what a month costs, and what that covers. */
export function describeCost(
  { rentBedrooms, pinB }: AreaDetailsView,
  { rent, monthlyTax, travel, total }: AreaCosts,
): readonly Words[] {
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
  if (!total) return [`No monthly total, as there is ${missing}.`];
  const known = parts.filter(([gbp]) => gbp !== null).map((part) => part[1]);
  const gbp = formatMonthlyGbp(total.gbp, travel.upTo).replace("/mo", " a month");
  return [
    { bold: gbp },
    ` for ${LISTS.and.format(known)}${missing ? `, with ${missing}` : ""}.`,
  ];
}

/**
 * Say whether the area meets the limits, or by how much it misses them. Leave
 * out whether it missed any until that is known, and always for made-up figures.
 */
export function describeLimits(
  view: AreaDetailsView,
  { total }: Pick<AreaCosts, "total">,
): { readonly text: string; readonly isMissed?: boolean } | null {
  const { details, mode, rentBedrooms, limits, engineSource } = view;
  const { maxCutoffMins, maxRentGbp, maxTotalGbp, fitsOthers, pending } = limits;
  if (engineSource === "demo") return null;
  // Hold the space, as nothing is within a limit until its figures arrive.
  if (details.loading || pending) return { text: "\u00a0" };
  if (limits.addingBuses) return { text: ADDING_BUSES };
  const mins = getModeMinutes(details, mode);
  const rent = getRentForBand(details, rentBedrooms);
  const hasRentLimit = maxRentGbp < MAX_RENT_UNCAPPED_GBP;
  const formatGbp = (gbp: number) => `\u00a3${gbp.toLocaleString("en-GB")}`;
  const rentLimit = `your ${formatGbp(maxRentGbp)} rent limit`;
  const totalLimit =
    maxTotalGbp !== undefined && `your ${formatGbp(maxTotalGbp)} total limit`;
  const commuteLimit = `your ${maxCutoffMins} min limit ${DAYS[mode]}`;
  const misses = [
    mins !== null &&
      mins > maxCutoffMins &&
      `${mins - maxCutoffMins} min over ${commuteLimit}.`,
    hasRentLimit &&
      (!(rent > 0)
        ? `No rent figure to check against your ${formatGbp(maxRentGbp)} limit.`
        : rent > maxRentGbp && `${formatGbp(rent - maxRentGbp)} over ${rentLimit}.`),
    // Without a route, the other sentences already say why there is no total.
    totalLimit &&
      mins !== null &&
      (!total?.complete
        ? `No total to check against ${totalLimit}.`
        : total.gbp > maxTotalGbp! &&
          `${formatGbp(total.gbp - maxTotalGbp!)} over ${totalLimit}.`),
    // An area out of reach is grey for that reason instead.
    mins !== null && !fitsOthers && "Outside your other limits.",
  ].filter(Boolean);
  if (misses.length > 0) return { text: misses.join(" "), isMissed: true };
  // The other sentences already say when there is no time to check.
  if (mins === null) return null;
  const both = hasRentLimit && totalLimit;
  const rentToo = hasRentLimit ? `,${both ? "" : " and"} ${rentLimit}` : "";
  const totalToo = totalLimit ? `, and ${totalLimit}` : "";
  return { text: `Within ${commuteLimit}${rentToo}${totalToo}.`, isMissed: false };
}
