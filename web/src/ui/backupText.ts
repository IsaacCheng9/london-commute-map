/** Put another way to go into words, such as when a line stops. */
import { nameService } from "../worker/services";
import {
  isHomebound,
  type BackupJourney,
  type Backups,
  type OtherStation,
  type ScheduledJourney,
  type WeekdayTrip,
} from "../worker/types";
import { describeDrive } from "./normalRoute";

/** Smallest loss that a train from outside the timetable could explain. */
const WORTH_MINS = 5;

/** What happens if one line, train company or bus on a journey stops. */
export interface Loss {
  /** Such as "without the Victoria line". */
  readonly without: string;
  /** The journey instead, or undefined if it takes about as long. */
  readonly backup?: BackupJourney;
  /** Such as "38 min", or why there is no time. */
  readonly time: string;
  /** Such as "11 longer", or empty if there is nothing to add. */
  readonly change: string;
  /** Extra minutes, if that is what the change says. */
  readonly longerMins?: number;
  /** Which end to drive, if only this way needs a car. The change says so too. */
  readonly drive?: string;
  /** Minutes that the change says are lost, or 0 if it says nothing. */
  readonly shownMins?: number;
  /** Whether the timetable may be missing a quicker way. */
  readonly isDoubtful: boolean;
  /** How bad it is, to find the worst: Infinity if nothing else gets there. */
  readonly rank: number;
}

function nameWithout(service: string): string {
  if (service === "Tram") return "without the tram";
  const name = service.replace(/^Bus /, "bus ");
  const article = /( line| Express|^DLR)$/.test(name) ? "the " : "";
  return `without ${article}${name}`;
}

/**
 * Return whether the timetable may be missing a quicker way. A longer way round
 * can need a train from outside it, and the engine also looks at half an hour
 * of journeys. On real data, that catches nearly all of those that do exist,
 * and doubts none for 09:00.
 */
function doubt(lossMins: number, mins: number, minsToEdge: number): boolean {
  return lossMins >= WORTH_MINS && Math.abs(minsToEdge) <= 30 + mins;
}

/** Say what costs more: the time on the way, or when to leave or arrive. */
function describeChange(
  extraMins: number,
  lossMins: number,
  homebound: boolean,
): string {
  if (lossMins <= 0) return "";
  if (extraMins >= lossMins) return `${extraMins} longer`;
  // Undo the minutes saved on the way, to say when to leave or arrive.
  const worseMins = lossMins - Math.min(extraMins, 0);
  return homebound
    ? `getting home ${worseMins} min later`
    : `leaving ${worseMins} min sooner`;
}

/** Name another station to use, and what its journey takes. */
export function describeOtherStation(
  { accessMode, stationName, dayMins, lossMins }: OtherStation,
  main: ScheduledJourney,
  homebound: boolean,
  minsToEdge: number,
): readonly [name: string, time: string] {
  const most = doubt(lossMins, dayMins, minsToEdge) ? "at most " : "";
  const change = describeChange(dayMins - main.dayMins, lossMins, homebound);
  return [
    `Or ${accessMode} ${homebound ? "from" : "to"} ${stationName}`,
    `${most}${dayMins} min, ${change || "about as long"}`,
  ];
}

/** The worst loss, with which of two workplaces it is for, such as "B: ". */
export type WorstLoss = Loss & { readonly workplace: string };

/** Judge the way to one workplace without each service it uses, in order. */
export function listLosses(
  { main, backups }: Backups["workplaces"][number],
  edgeMins: number,
  trip: WeekdayTrip,
  tripMins: number,
): readonly Loss[] {
  const homebound = isHomebound(trip);
  const services = new Set(
    main.legs.flatMap(({ mode, routeName }) =>
      mode ? nameService(routeName) : [],
    ),
  );
  return [...services].map((service): Loss => {
    const without = nameWithout(service);
    const backup = backups.find((one) => one.service === service);
    if (!backup) {
      return { without, time: "About as long", change: "", isDoubtful: false, rank: 0 };
    }
    const { mins, lossMins } = backup;
    const mainMins = main.mins!;
    // Without any way to time, allow for one that takes half an hour longer.
    const isDoubtful = doubt(lossMins, mins ?? mainMins + 30, tripMins - edgeMins);
    if (mins === null) {
      return {
        ...{ without, backup, change: "", isDoubtful },
        // Lifting a limit, or adding buses, may still give a way.
        time: isDoubtful ? "Not certain" : "No other way within your limits",
        rank: isDoubtful ? Number.MAX_VALUE : Infinity,
      };
    }
    const extraMins = mins - mainMins;
    const isLonger = lossMins > 0 && extraMins >= lossMins;
    const needsCar = backup.accessMode === "drive" && main.accessMode !== "drive";
    const drive = needsCar ? describeDrive(homebound) : "";
    const change = [describeChange(extraMins, lossMins, homebound), drive];
    return {
      ...{ without, backup, drive, isDoubtful, rank: lossMins },
      time: `${isDoubtful ? "At most " : ""}${mins} min`,
      change: change.filter(Boolean).join(", "),
      shownMins:
        lossMins > 0 ? Math.max(extraMins, lossMins - Math.min(extraMins, 0)) : 0,
      ...(isLonger && { longerMins: extraMins }),
    };
  });
}

/** Find the worst loss on any journey, or nothing if none costs much. */
export function findWorst(
  losses: readonly (readonly Loss[])[],
): WorstLoss | undefined {
  return losses
    .flatMap((list, index) =>
      list.map((loss) => ({
        ...loss,
        workplace: losses.length > 1 ? `${"AB"[index]}: ` : "",
      })),
    )
    .filter(({ backup }) => backup)
    .reduce<WorstLoss | undefined>(
      (worst, loss) => (worst && worst.rank >= loss.rank ? worst : loss),
      undefined,
    );
}
