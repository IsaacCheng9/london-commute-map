/** Put a journey, and what can delay it, into words. */
import type { LineStatuses } from "../../app/statusPills";
import {
  dropLineName,
  nameService,
  splitRoute,
  splitStop,
} from "../../worker/services";
import type {
  HexExplanation,
  ResolvedPin,
  RouteLeg,
  TransitMode,
} from "../../worker/types";
import { isDirectWalkOnly, type Journey } from "../journeys";
import { nameOffice } from "../officeWalk";
import { matchLineLiveStatus } from "../tflStatus";
import { isWalkOnly } from "./figures";

export const MODE_LABELS: Readonly<Record<TransitMode, string>> = {
  national_rail: "National Rail",
  tube: "Tube",
  elizabeth: "Elizabeth line",
  overground: "Overground",
  dlr: "DLR",
  bus: "Bus",
  tram: "Tram",
  river_bus: "River Bus",
};

const ACCESS_VERBS = { walk: "Walk", cycle: "Cycle", drive: "Drive" };

/** Name the source of a leg's delay figures. */
function nameDelaySource(mode: TransitMode): string {
  if (mode === "national_rail") return "Operator estimate";
  return mode === "elizabeth" || mode === "overground"
    ? "Line or operator estimate"
    : "Line average";
}

/** Give a ride's delay figures, or nothing for a walk between two stops. */
export const describeLegDelays = (leg: RouteLeg): string | null =>
  leg.mode === undefined
    ? null
    : `${nameDelaySource(leg.mode)}: ${leg.cancelRatePct.toFixed(1)}% cancelled \u00b7 ${Number(leg.p90DelayMins.toFixed(1))} min late on a bad day (P90)`;

/** Name a ride's line and where it ends. A drawing says which are buses. */
export function nameRoute(
  routeName: string,
): readonly [line: string, towards: string | undefined] {
  const [line, towards] = splitRoute(dropLineName(routeName));
  return [line.replace(/^Bus /, ""), towards];
}

/** Return a concise line or operator label for compact coloured route pills. */
export function shortLineName(mode: TransitMode, routeName: string): string {
  const service = nameService(routeName);
  if (mode === "bus") {
    return /^Bus\b/i.test(service) ? service : `Bus ${service}`;
  }
  if (mode === "tube" || mode === "elizabeth" || mode === "overground") {
    return service.replace(/ line$/i, "");
  }
  return service;
}

/** Name a stop with what runs there, but without a line that it repeats. */
function nameStop(stop: string): string {
  const [place, service] = splitStop(stop);
  return service ? `${place} (${service})` : stop;
}

/** Say where a ride goes, or which part of a station a walk is through. */
export function describeStops({ mode, routeName, fromStop, toStop }: RouteLeg): string {
  // The walk to a platform names its line, and the walk out only the station.
  if (routeName === "Station entry") return nameStop(toStop);
  if (routeName === "Station exit") return toStop;
  const [from, fromService] = splitStop(fromStop);
  const [to, toService] = splitStop(toStop);
  if (mode || from !== to) return `${from} \u2192 ${to}`;
  if (fromService === toService) return to;
  // Without both services, only the two ends say which way the walk goes.
  return fromService && toService
    ? `${to}: ${fromService} \u2192 ${toService}`
    : `${nameStop(fromStop)} \u2192 ${nameStop(toStop)}`;
}

export const capitalise = (text: string): string =>
  text[0]!.toUpperCase() + text.slice(1);

/** Return what is wrong on a ride's line now, or null if nothing is. */
export function findDisruption(
  { mode, routeName }: RouteLeg,
  liveStatuses: LineStatuses | undefined,
) {
  const status = mode && matchLineLiveStatus(routeName, mode, liveStatuses);
  return status && status.severity !== "good" ? status : null;
}

/** Name the lines, train companies or modes ridden, in order, to summarise a route. */
export function describeRoute(
  { legs, walkMins, accessMode, officeWalkMins }: Journey,
  homebound: boolean,
): string {
  if (walkMins === undefined) return "No route available";
  const rides = legs.flatMap(({ mode, routeName }) => {
    if (!mode) return [];
    return mode === "tube" || mode === "national_rail" || mode === "overground"
      ? nameService(routeName)
      : MODE_LABELS[mode];
  });
  if (rides.length > 0) return rides.join(", then ");
  const access = ACCESS_VERBS[accessMode];
  // Any leg left here is a walk between two stops.
  const alsoWalks = officeWalkMins > 0 || legs.length > 0;
  if (accessMode === "walk" || !alsoWalks) return `${access} all the way`;
  return homebound
    ? `Walk, then ${access.toLowerCase()}`
    : `${access}, then walk`;
}

/** A way to or from a stop that no line runs on. */
export interface WalkStep {
  readonly label: string;
  readonly mins: number;
  readonly caption?: string;
}
export type Step = WalkStep | RouteLeg;

/** Return the duration in minutes for a walk step or route leg. */
export function getStepDurationMins(step: Step): number {
  return "label" in step ? step.mins : step.durationMins;
}

/**
 * Show the proportional duration strip only when the journey has at least two
 * steps or a transit leg, and at least one positive-duration step. Single-step
 * walk-only journeys skip it to avoid redundant chrome.
 */
export function shouldShowDurationBar(steps: readonly Step[]): boolean {
  if (steps.length === 0) return false;
  const hasTransit = steps.some(
    (step) => !("label" in step) && step.mode !== undefined,
  );
  if (steps.length < 2 && !hasTransit) return false;
  return steps.some((step) => getStepDurationMins(step) > 0);
}

/** List the walks and rides of a journey, in order, or none without a route. */
export function listSteps(
  journey: Journey,
  homebound: boolean,
): readonly Step[] {
  const { pin, legs, stationName, walkMins, accessMode } = journey;
  const { officeStationName, officeWalkMins } = journey;
  if (stationName === undefined || walkMins === undefined) return [];
  if (isWalkOnly(journey)) {
    const way = homebound ? "home from" : "to";
    const label = `Walk directly ${way} ${nameOffice(pin)}`;
    return [{ label, mins: walkMins }];
  }
  const homeStep: WalkStep = {
    label: `${ACCESS_VERBS[accessMode]} ${homebound ? "home from" : "to"} ${stationName}`,
    mins: walkMins,
    ...(accessMode === "drive" && {
      caption: `${homebound ? "Includes 5 min to walk to the car." : "Includes 5 min to park and walk in."} Leaves out traffic on the day and whether the car park is full.`,
    }),
  };
  const officeSteps: WalkStep[] =
    officeWalkMins > 0
      ? [
          {
            label: `Walk to ${homebound ? officeStationName : nameOffice(pin)}`,
            mins: officeWalkMins,
          },
        ]
      : [];
  return homebound
    ? [...officeSteps, ...legs, homeStep]
    : [homeStep, ...legs, ...officeSteps];
}

/** Say why a bad day adds less than the worst delay on one line would. */
export function describeCushion(
  { legs, walkMins, directWalkMins, scheduledMins, p90Mins }: HexExplanation,
  pinB: ResolvedPin | null,
): string | null {
  if (pinB || isDirectWalkOnly(legs, walkMins, directWalkMins)) return null;
  if (scheduledMins === null || p90Mins === null) return null;
  const spread = p90Mins - scheduledMins;
  const delays = legs.flatMap(({ mode, p90DelayMins }) =>
    mode !== undefined && Number.isFinite(p90DelayMins) ? [p90DelayMins] : [],
  );
  if (spread < 0 || Math.round(Math.max(...delays)) <= spread) return null;
  return `A bad day adds less to the whole journey (${spread} min) when other departures or routes can absorb one line's delays.`;
}
