/** Format the hero commute, rent, total and limit verdict for Area Details. */
import type { AreaDetailsView } from "../../app/areaDetails";
import { MAX_RENT_UNCAPPED_GBP } from "../../map/hexLayer";
import { ADDING_BUSES } from "../../state/appState";
import {
  formatRentBedroomShortLabel,
  getModeMinutes,
  getRentForBand,
  isHomebound,
  type HexExplanation,
  type ReliabilityMode,
} from "../../worker/types";
import { formatMonthlyGbp } from "../monthlyCost";
import { formatOfficeDays } from "../officeDays";
import { DEFAULT_RAILCARD, formatRailcard } from "../railcard";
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

export interface LimitSummary {
  readonly text: string;
  /** Compact header pill label, omitted while waiting for figures. */
  readonly badge?: string;
  readonly isMissed?: boolean;
  readonly isAddingBuses?: boolean;
}

export interface CommuteHero {
  readonly label: string;
  readonly primary: string;
  readonly primaryTitle?: string;
  readonly isDual?: boolean;
  readonly isUnavailable?: boolean;
  readonly secondary: string | null;
}

export interface CostHero {
  readonly isTotalPrimary: boolean;
  readonly label: string;
  readonly primaryAmount: string;
  readonly primaryUnit: string | null;
  readonly isPrimaryLoading: boolean;
  readonly isPrimaryMissing: boolean;
  /** Compact sizing when primary text includes a prefix or suffix like "Up to". */
  readonly isPrimaryLong: boolean;
  readonly secondaryText: string;
  readonly isSecondaryLoading: boolean;
  readonly isSecondaryMissing: boolean;
  readonly showTotalNote: boolean;
  readonly totalNote: string;
}

/** Say which kind of day a time allows for. */
const DAYS = {
  scheduled: "with no delays",
  p50: "on a typical day",
  p90: "on a bad day",
} as const;

const COMMUTE_LABELS: Record<ReliabilityMode, string> = {
  scheduled: "Scheduled commute",
  p50: "Typical commute",
  p90: "Bad day commute",
};

const AND_LIST = new Intl.ListFormat("en-GB");

const formatGbp = (gbp: number) => `\u00a3${Math.round(gbp).toLocaleString("en-GB")}`;

/** Return whether either workplace journey drives to a station. */
function usesCar(details: HexExplanation): boolean {
  return (
    details.accessMode === "drive" ||
    details.pinAAccessMode === "drive" ||
    details.pinBAccessMode === "drive"
  );
}

/** Summarise non-walking access briefly so it fits in the secondary line. */
function describeShortAccess(details: HexExplanation): string | null {
  const { accessMode, legs } = details;
  if (accessMode === "drive") {
    return legs.some(({ mode }) => mode) ? "incl. drive" : "by car";
  }
  if (accessMode === "cycle") {
    return legs.some(({ mode }) => mode) ? "incl. cycle" : "by bike";
  }
  if (usesCar(details)) return "incl. drive";
  return null;
}

/** Return per-workplace active minutes when both are known in couple mode. */
function getDualCommuteMins(
  view: AreaDetailsView,
): readonly [number, number] | null {
  if (!view.pinB) return null;
  const cell = view.cells?.find((c) => c.h3Index === view.details.h3Index);
  if (
    typeof cell?.pinAMins === "number" &&
    typeof cell?.pinBMins === "number"
  ) {
    return [cell.pinAMins, cell.pinBMins];
  }
  const workplaces = view.backups?.workplaces;
  if (workplaces && workplaces.length === 2) {
    const a = workplaces[0]!.main.dayMins;
    const b = workplaces[1]!.main.dayMins;
    if (Number.isFinite(a) && Number.isFinite(b)) return [a, b];
  }
  return null;
}

/** Format the Commute hero tile for the active mode and workplace setup. */
export function describeCommuteHero(view: AreaDetailsView): CommuteHero {
  const { details, mode, trip, pinA, pinB } = view;
  const { scheduledMins, p50Mins, p90Mins } = details;
  const label = COMMUTE_LABELS[mode];
  const activeMins = getModeMinutes(details, mode);
  const direction = isHomebound(trip) ? "Home from" : "To";

  if (scheduledMins === null) {
    return {
      label,
      primary: "No route",
      isUnavailable: true,
      secondary: pinB ? "To both workplaces" : "With these settings",
    };
  }

  if (activeMins === null) {
    return {
      label,
      primary: "Too late",
      isUnavailable: true,
      secondary:
        p50Mins !== null ? `${p50Mins}m typical` : `${scheduledMins}m scheduled`,
    };
  }

  const dualMins = getDualCommuteMins(view);
  const primary = dualMins
    ? `A ${dualMins[0]}m \u00b7 B ${dualMins[1]}m`
    : `${activeMins} min`;
  const primaryTitle = dualMins
    ? `${pinA.label}: ${dualMins[0]} min \u00b7 ${pinB!.label}: ${dualMins[1]} min`
    : pinB
      ? `Longer commute ${isHomebound(trip) ? "home from" : "to"} ${pinA.label} and ${pinB.label}`
      : `${direction} ${pinA.label}`;

  let otherDay: string;
  if (mode === "p50") {
    otherDay = p90Mins !== null ? `${p90Mins}m bad` : "Bad day too late";
  } else if (p50Mins !== null) {
    otherDay = `${p50Mins}m typical`;
  } else if (mode === "p90") {
    otherDay = `${scheduledMins}m scheduled`;
  } else {
    otherDay = "Delays too late";
  }

  const access = describeShortAccess(details);
  const secondaryParts = [
    otherDay,
    ...(access ? [access] : []),
  ];

  return {
    label,
    primary,
    primaryTitle,
    isDual: dualMins !== null,
    secondary: secondaryParts.join(" \u00b7 "),
  };
}

/** Explain what the monthly total includes for the user's active settings. */
export function describeTotalNote(
  view: AreaDetailsView,
  costs: AreaCosts,
): string {
  const { rentBedrooms, pinB, travel, details } = view;
  const { rent, monthlyTax, travel: travelCost, total } = costs;
  const home =
    rentBedrooms === "all"
      ? "typical"
      : formatRentBedroomShortLabel(rentBedrooms);
  const days = formatOfficeDays(travel.officeDays);
  const both = pinB ? " to both workplaces" : "";
  const travelExtras = [
    ...(travel.railcard === DEFAULT_RAILCARD
      ? []
      : [formatRailcard(travel.railcard).replace(/^with /, "")]),
    ...(usesCar(details) ? [`${formatGbp(travel.parkingGbp)}/day station parking`] : []),
  ];
  const extrasText =
    travelExtras.length > 0 ? ` with ${AND_LIST.format(travelExtras)}` : "";
  const travelLabel = `commute travel${both} for ${days}${extrasText}`;

  if (!total) {
    const reason =
      rent === null
        ? `estimated ${home} rent is not known`
        : "council tax and travel are not known";
    return (
      `No monthly total here because ${reason}. ` +
      `Monthly totals combine estimated ${home} rent, Band D council tax and ` +
      `${travelLabel}, excluding utility bills.`
    );
  }

  const included: string[] = [];
  const missing: string[] = [];
  if (rent !== null) {
    included.push(`estimated ${home} rent (${formatGbp(rent)})`);
  }
  if (monthlyTax !== null) {
    included.push(`Band D council tax (${formatGbp(monthlyTax)})`);
  } else {
    missing.push("council tax");
  }
  if (travelCost.gbp !== null) {
    const travelAmount = formatMonthlyGbp(travelCost.gbp, travelCost.upTo)
      .replace("/mo", "")
      .replace("Up", "up");
    included.push(`${travelLabel} (${travelAmount})`);
  } else {
    missing.push("travel");
  }

  const parts = [
    `Includes ${AND_LIST.format(included)}, excluding utility bills.`,
    ...(missing.length > 0
      ? [`${capitaliseFirst(AND_LIST.format(missing))} ${missing.length === 1 ? "is" : "are"} not known here.`]
      : []),
    ...(travelCost.upTo
      ? ["'Up to' leaves out a season ticket or weekly cap, so travel will often cost less."]
      : []),
    "Change office days or railcard under Monthly cost.",
  ];
  return parts.join(" ");
}

function capitaliseFirst(text: string): string {
  return text ? text[0]!.toUpperCase() + text.slice(1) : text;
}

/** Format the Cost hero tile, swapping Rent and Total when budgeting by total. */
export function describeCostHero(
  view: AreaDetailsView,
  costs: AreaCosts,
): CostHero {
  const { rentBedrooms, details } = view;
  const isTotalPrimary = Boolean(view.isTotalBudget);
  const { rent, total, travel } = costs;
  const bandLabel =
    rentBedrooms === "all"
      ? "Typical"
      : formatRentBedroomShortLabel(rentBedrooms);
  const isRentMissing = rent === null;
  const totalNote = describeTotalNote(view, costs);

  if (isTotalPrimary) {
    const label = `${bandLabel} total`;
    const secondaryText = isRentMissing ? "No rent" : `${formatGbp(rent)} rent`;

    if (details.loading) {
      return {
        isTotalPrimary: true,
        label,
        primaryAmount: "\u2026",
        primaryUnit: null,
        isPrimaryLoading: true,
        isPrimaryMissing: false,
        isPrimaryLong: false,
        secondaryText,
        isSecondaryLoading: false,
        isSecondaryMissing: isRentMissing,
        showTotalNote: false,
        totalNote,
      };
    }

    if (!total) {
      return {
        isTotalPrimary: true,
        label,
        primaryAmount: "Not known",
        primaryUnit: null,
        isPrimaryLoading: false,
        isPrimaryMissing: true,
        isPrimaryLong: false,
        secondaryText,
        isSecondaryLoading: false,
        isSecondaryMissing: isRentMissing,
        showTotalNote: true,
        totalNote,
      };
    }

    const totalAmount = formatMonthlyGbp(total.gbp, travel.upTo).replace(
      "/mo",
      "",
    );
    return {
      isTotalPrimary: true,
      label,
      primaryAmount: totalAmount,
      primaryUnit: total.complete ? "/mo" : " partial",
      isPrimaryLoading: false,
      isPrimaryMissing: false,
      isPrimaryLong: travel.upTo || !total.complete,
      secondaryText,
      isSecondaryLoading: false,
      isSecondaryMissing: isRentMissing,
      showTotalNote: true,
      totalNote,
    };
  }

  const label = `${bandLabel} rent`;
  const rentAmount = isRentMissing ? "Not known" : formatGbp(rent);
  const rentUnit = isRentMissing ? null : "/mo";

  if (details.loading) {
    return {
      isTotalPrimary: false,
      label,
      primaryAmount: rentAmount,
      primaryUnit: rentUnit,
      isPrimaryLoading: false,
      isPrimaryMissing: isRentMissing,
      isPrimaryLong: false,
      secondaryText: "\u2026",
      isSecondaryLoading: true,
      isSecondaryMissing: false,
      showTotalNote: false,
      totalNote,
    };
  }

  if (!total) {
    return {
      isTotalPrimary: false,
      label,
      primaryAmount: rentAmount,
      primaryUnit: rentUnit,
      isPrimaryLoading: false,
      isPrimaryMissing: isRentMissing,
      isPrimaryLong: false,
      secondaryText: "No total",
      isSecondaryLoading: false,
      isSecondaryMissing: true,
      showTotalNote: true,
      totalNote,
    };
  }

  const totalAmount = formatMonthlyGbp(total.gbp, travel.upTo).replace(
    "/mo",
    "",
  );
  return {
    isTotalPrimary: false,
    label,
    primaryAmount: rentAmount,
    primaryUnit: rentUnit,
    isPrimaryLoading: false,
    isPrimaryMissing: isRentMissing,
    isPrimaryLong: false,
    secondaryText: total.complete
      ? `${totalAmount} total`
      : `${totalAmount} partial`,
    isSecondaryLoading: false,
    isSecondaryMissing: false,
    showTotalNote: true,
    totalNote,
  };
}

/**
 * Say whether the area meets the limits, or by how much it misses them. Leave
 * out whether it missed any until that is known, and always for made-up figures.
 */
export function describeLimits(
  view: AreaDetailsView,
  { total }: Pick<AreaCosts, "total">,
): LimitSummary | null {
  const { details, mode, rentBedrooms, limits, engineSource } = view;
  const { maxCutoffMins, maxRentGbp, maxTotalGbp, fitsOthers, pending } = limits;
  if (engineSource === "demo") return null;
  // Hold off until every limit's figures have arrived.
  if (details.loading || pending) return { text: "\u00a0" };
  if (limits.addingBuses) {
    return {
      text: ADDING_BUSES,
      badge: "Adding buses\u2026",
      isAddingBuses: true,
    };
  }
  const mins = getModeMinutes(details, mode);
  const rent = getRentForBand(details, rentBedrooms);
  const hasRentLimit = maxRentGbp < MAX_RENT_UNCAPPED_GBP;
  const rentLimit = `your ${formatGbp(maxRentGbp)} rent limit`;
  const totalLimit =
    maxTotalGbp !== undefined && `your ${formatGbp(maxTotalGbp)} total limit`;
  const commuteLimit = `your ${maxCutoffMins} min limit ${DAYS[mode]}`;

  const misses: string[] = [];
  const missedTags: string[] = [];
  if (mins !== null && mins > maxCutoffMins) {
    misses.push(`${mins - maxCutoffMins} min over ${commuteLimit}.`);
    missedTags.push("Over time");
  }
  if (hasRentLimit) {
    if (!(rent > 0)) {
      misses.push(
        `No rent figure to check against your ${formatGbp(maxRentGbp)} limit.`,
      );
      missedTags.push("No rent");
    } else if (rent > maxRentGbp) {
      misses.push(`${formatGbp(rent - maxRentGbp)} over ${rentLimit}.`);
      missedTags.push("Over rent");
    }
  }
  // Without a route, the commute tile already says why there is no total.
  if (totalLimit && mins !== null) {
    if (!total?.complete) {
      misses.push(`No total to check against ${totalLimit}.`);
      missedTags.push("No total");
    } else if (total.gbp > maxTotalGbp!) {
      misses.push(`${formatGbp(total.gbp - maxTotalGbp!)} over ${totalLimit}.`);
      missedTags.push("Over total");
    }
  }
  // An area out of reach is grey for that reason instead.
  if (mins !== null && !fitsOthers) {
    misses.push("Outside your other limits.");
    missedTags.push("Outside limits");
  }

  if (misses.length > 0) {
    return {
      text: misses.join(" "),
      badge:
        missedTags.length === 1
          ? missedTags[0]!
          : `${missedTags.length} limits missed`,
      isMissed: true,
    };
  }
  // Without a time to check, omit the badge.
  if (mins === null) return null;
  const both = hasRentLimit && totalLimit;
  const rentToo = hasRentLimit ? `,${both ? "" : " and"} ${rentLimit}` : "";
  const totalToo = totalLimit ? `, and ${totalLimit}` : "";
  return {
    text: `Within ${commuteLimit}${rentToo}${totalToo}.`,
    badge: "Fits",
    isMissed: false,
  };
}
