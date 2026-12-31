import type {
  HexExplanation,
  ResolvedAccessMode,
  ResolvedPin,
  RouteLeg,
} from "../worker/types";

/** One workplace's route, named the same way for the first and second. */
export interface Journey {
  readonly pin: ResolvedPin;
  readonly legs: readonly RouteLeg[];
  readonly stationName: string | undefined;
  readonly walkMins: number | undefined;
  readonly directWalkMins: number | undefined;
  readonly accessMode: ResolvedAccessMode;
  readonly officeStationName: string;
  readonly officeWalkMins: number;
  readonly leaveArriveMins: readonly [number, number] | undefined;
}

/** List the route to each workplace. */
export function getJourneys(
  exp: HexExplanation,
  pinA: ResolvedPin,
  pinB: ResolvedPin | null,
): readonly [Journey, ...Journey[]] {
  // With two workplaces, the unlettered figures are for the longer commute.
  const first: Journey = {
    pin: pinA,
    legs: exp.legs,
    stationName: pinB ? exp.pinAStationName : exp.bestStationName,
    walkMins: pinB ? exp.pinAWalkMins : exp.walkMins,
    directWalkMins: exp.directWalkMins,
    accessMode:
      exp.pinAAccessMode ?? (pinB ? undefined : exp.accessMode) ?? "walk",
    officeStationName: exp.pinAOfficeStationName ?? pinA.snappedStationName,
    officeWalkMins: exp.pinAOfficeWalkMins ?? pinA.snapWalkMins,
    leaveArriveMins: exp.leaveArriveMins,
  };
  if (!pinB || !exp.pinBLegs) return [first];
  return [
    first,
    {
      pin: pinB,
      legs: exp.pinBLegs,
      stationName: exp.pinBStationName,
      walkMins: exp.pinBWalkMins,
      directWalkMins: exp.pinBDirectWalkMins,
      accessMode: exp.pinBAccessMode ?? "walk",
      officeStationName: exp.pinBOfficeStationName ?? pinB.snappedStationName,
      officeWalkMins: exp.pinBOfficeWalkMins ?? pinB.snapWalkMins,
      leaveArriveMins: exp.pinBLeaveArriveMins,
    },
  ];
}

/** Return whether a route is a walk all the way, with no train or bus. */
export function isDirectWalkOnly(
  legs: readonly RouteLeg[],
  walkMins: number | undefined,
  directWalkMins: number | undefined,
): boolean {
  return (
    legs.length === 0 &&
    directWalkMins !== undefined &&
    walkMins === directWalkMins
  );
}
