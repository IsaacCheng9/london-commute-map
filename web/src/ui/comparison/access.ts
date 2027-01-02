/** Work out how each column gets to the station, and what it rides. */
import {
  formatCommuteMins,
  type HexCommuteCell,
  type HexExplanation,
  type ResolvedAccessMode,
  type RouteLeg,
  type TransitMode,
} from "../../worker/types";
import { nameService } from "../../worker/services";
import { getModeTagClass } from "../modeTag";
import { getTubeLineSlug, type TubeLineSlug } from "../tubeLines";
import { isDirectWalkOnly } from "../journeys";
import type { ComparisonPanelViewState } from "./panel";

export interface ComparisonModePill {
  readonly label: string;
  readonly className: string;
  readonly mode: TransitMode;
}

export interface ComparisonTransitDot {
  readonly label: string;
  /** Mode and line colour classes (mode-tag--*) reused from areaDetails.css. */
  readonly colorClassName: string;
}

const TUBE_SHORT_LABELS: Readonly<Record<TubeLineSlug, string>> = {
  bakerloo: "Bakerloo",
  central: "Central",
  circle: "Circle",
  district: "District",
  "hammersmith-city": "H&C",
  jubilee: "Jubilee",
  metropolitan: "Metropolitan",
  northern: "Northern",
  piccadilly: "Piccadilly",
  victoria: "Victoria",
  "waterloo-city": "W&C",
};

const COMPACT_MODE_LABELS: Readonly<
  Record<Exclude<TransitMode, "national_rail" | "overground">, string>
> = {
  tube: "Tube",
  elizabeth: "Elizabeth",
  dlr: "DLR",
  bus: "Bus",
  tram: "Tram",
  river_bus: "River Bus",
};

function formatCompactMinutes(value: number | null): string {
  return value === null ? "\u2014" : `${value}m`;
}

/** Name the lines, train companies and other services on a journey, once each. */
export function getComparisonModePills(
  legs: readonly RouteLeg[],
  pinBLegs?: readonly RouteLeg[],
): readonly ComparisonModePill[] {
  const combined = pinBLegs ? [...legs, ...pinBLegs] : legs;
  const pills: ComparisonModePill[] = [];

  for (const { mode, routeName } of combined) {
    if (!mode) continue;
    const slug = mode === "tube" ? getTubeLineSlug(routeName) : null;
    const label =
      mode === "national_rail" || mode === "overground"
        ? nameService(routeName).replace(/ (Railway|line)$/, "")
        : slug
          ? TUBE_SHORT_LABELS[slug]
          : COMPACT_MODE_LABELS[mode];
    if (pills.some((pill) => pill.label === label)) continue;
    pills.push({
      label,
      className: getModeTagClass(mode, routeName),
      mode,
    });
  }

  return pills;
}

/** Extract ordered unique transit line colour dots for a column heading. */
export function getColumnTransitDots(
  exp: HexExplanation | undefined,
  coupleMode: boolean,
): readonly ComparisonTransitDot[] {
  if (!exp) return [];
  let pills: readonly ComparisonModePill[];
  if (coupleMode && hasCouplePinBData(exp)) {
    const pinADirectWalk = isDirectWalkOnly(
      exp.legs,
      exp.pinAWalkMins,
      exp.directWalkMins,
    );
    const pinBDirectWalk =
      exp.pinBLegs !== undefined &&
      isDirectWalkOnly(exp.pinBLegs, exp.pinBWalkMins, exp.pinBDirectWalkMins);
    pills = getComparisonModePills(
      pinADirectWalk ? [] : exp.legs,
      pinBDirectWalk ? [] : exp.pinBLegs,
    );
  } else {
    if (isDirectWalkOnly(exp.legs, exp.walkMins, exp.directWalkMins)) {
      return [];
    }
    pills = getComparisonModePills(exp.legs);
  }
  return pills.map(({ label, className }) => ({
    label,
    colorClassName: className
      .split(" ")
      .filter((token) => token.startsWith("mode-tag--"))
      .join(" "),
  }));
}

interface ColumnAccessDisplay {
  readonly text: string;
  readonly muted: boolean;
  readonly comparableMins: number | null;
  readonly pills: readonly ComparisonModePill[];
}

function hasCouplePinBData(exp: HexExplanation): boolean {
  return (
    exp.pinBLegs !== undefined ||
    exp.pinBWalkMins !== undefined ||
    exp.pinBDirectWalkMins !== undefined ||
    exp.pinBStationName !== undefined
  );
}

function formatAccessDuration(
  walkMins: number | undefined,
  accessMode: ResolvedAccessMode | undefined,
  directWalkOnly: boolean,
): string | null {
  if (walkMins === undefined || !Number.isFinite(walkMins) || walkMins < 0) {
    return null;
  }
  if (directWalkOnly) {
    return `${walkMins}m direct walk`;
  }
  return `${walkMins}m ${accessMode ?? "walk"}`;
}

/** Say how long the way to the station takes, and which modes follow it. */
export function resolveColumnAccess(
  exp: HexExplanation | undefined,
  cell: HexCommuteCell | undefined,
  coupleMode: boolean,
  loading: boolean,
): ColumnAccessDisplay {
  if (!exp) {
    if (
      cell?.walkMins !== undefined &&
      Number.isFinite(cell.walkMins) &&
      cell.walkMins >= 0
    ) {
      return {
        text: `${cell.walkMins}m ${cell.accessMode ?? "walk"}`,
        muted: false,
        comparableMins: coupleMode ? null : cell.walkMins,
        pills: [],
      };
    }
    return {
      text: cell !== undefined || loading ? "\u2026" : "Unavailable",
      muted: true,
      comparableMins: null,
      pills: [],
    };
  }

  if (coupleMode && hasCouplePinBData(exp)) {
    const pinAWalk = exp.pinAWalkMins;
    const pinAAccessMode = exp.pinAAccessMode ?? "walk";
    const pinADirectWalk = isDirectWalkOnly(
      exp.legs,
      pinAWalk,
      exp.directWalkMins,
    );
    const aLabel = formatAccessDuration(
      pinAWalk,
      pinAAccessMode,
      pinADirectWalk,
    );

    const pinBWalk = exp.pinBWalkMins;
    const pinBAccessMode = exp.pinBAccessMode ?? "walk";
    const pinBDirectWalk =
      exp.pinBLegs !== undefined &&
      isDirectWalkOnly(exp.pinBLegs, pinBWalk, exp.pinBDirectWalkMins);
    const bLabel = formatAccessDuration(
      pinBWalk,
      pinBAccessMode,
      pinBDirectWalk,
    );

    const pills = getComparisonModePills(
      pinADirectWalk ? [] : exp.legs,
      pinBDirectWalk ? [] : exp.pinBLegs,
    );

    if (aLabel === null && bLabel === null) {
      return {
        text: "\u2014",
        muted: true,
        comparableMins: null,
        pills,
      };
    }
    if (aLabel !== null && aLabel === bLabel) {
      const comparableMins =
        !pinADirectWalk && !pinBDirectWalk && pinAWalk !== undefined
          ? pinAWalk
          : null;
      return {
        text: aLabel,
        muted: false,
        comparableMins,
        pills,
      };
    }
    return {
      text: `A: ${aLabel ?? "\u2014"} \u00b7 B: ${bLabel ?? "\u2014"}`,
      muted: false,
      comparableMins: null,
      pills,
    };
  }

  if (
    exp.walkMins === undefined ||
    !Number.isFinite(exp.walkMins) ||
    exp.walkMins < 0
  ) {
    return {
      text: "\u2014",
      muted: true,
      comparableMins: null,
      pills: getComparisonModePills(exp.legs),
    };
  }

  const directWalkOnly = isDirectWalkOnly(
    exp.legs,
    exp.walkMins,
    exp.directWalkMins,
  );
  if (directWalkOnly) {
    return {
      text: `${exp.walkMins}m direct walk`,
      muted: false,
      comparableMins: null,
      pills: [],
    };
  }

  return {
    text: `${exp.walkMins}m ${exp.accessMode ?? "walk"}`,
    muted: false,
    comparableMins: exp.walkMins,
    pills: getComparisonModePills(exp.legs),
  };
}

/**
 * Give each workplace's own part under the longer of the two commutes, or null
 * with one workplace or before those are known.
 */
export function describeWorkplaces(
  { coupleMode, pinALabel, pinBLabel }: ComparisonPanelViewState,
  exp: HexExplanation | undefined,
  cell: HexCommuteCell | undefined,
): { readonly text: string; readonly title: string } | null {
  if (!coupleMode) return null;
  if (cell && (cell.pinAMins !== undefined || cell.pinBMins !== undefined)) {
    return {
      text: `Pin A ${formatCompactMinutes(cell.pinAMins ?? null)} / Pin B ${formatCompactMinutes(cell.pinBMins ?? null)}`,
      title: `${pinALabel}: ${formatCommuteMins(cell.pinAMins)} / ${pinBLabel}: ${formatCommuteMins(cell.pinBMins)}`,
    };
  }
  if (!exp || !(exp.pinAStationName || exp.pinBStationName)) return null;
  const pinADirectWalk = isDirectWalkOnly(
    exp.legs,
    exp.pinAWalkMins,
    exp.directWalkMins,
  );
  const pinBDirectWalk =
    exp.pinBLegs !== undefined &&
    isDirectWalkOnly(exp.pinBLegs, exp.pinBWalkMins, exp.pinBDirectWalkMins);
  const title = `Pin A (${pinALabel}): ${exp.pinAStationName ?? "No route"} / Pin B (${pinBLabel}): ${exp.pinBStationName ?? "No route"}`;
  if (!pinADirectWalk && !pinBDirectWalk) {
    const aWalk = formatCompactMinutes(exp.pinAWalkMins ?? null);
    const bWalk = formatCompactMinutes(exp.pinBWalkMins ?? null);
    return { text: `Pin A ${aWalk} / Pin B ${bWalk} access`, title };
  }
  const describe = (mins: number | undefined, isDirect: boolean) =>
    mins === undefined
      ? "\u2014"
      : `${mins}m ${isDirect ? "direct walk" : "access"}`;
  const aPart = describe(exp.pinAWalkMins, pinADirectWalk);
  const bPart = describe(exp.pinBWalkMins, pinBDirectWalk);
  return { text: `Pin A ${aPart} / Pin B ${bPart}`, title };
}
