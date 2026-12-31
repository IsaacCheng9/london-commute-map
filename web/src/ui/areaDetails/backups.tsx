/** Show another way to go if a line on the journey stops. */
import type { AreaDetailsView } from "../../app/areaDetails";
import { nameService } from "../../worker/services";
import {
  formatClockMins,
  isHomebound,
  type ResolvedPin,
} from "../../worker/types";
import type { Journey } from "../journeys";
import { findWorst, listLosses, type Loss } from "../backupText";
import { getTripMins } from "./figures";
import { loadingSection, type Section } from "./fold";
import { Steps } from "./journey";
import { findDisruption } from "./journeyText";

const TITLE = "If a line stops";
const NO_RIDES = "This journey uses no trains or buses";
const NO_ROUTE = "No route available";
/** TfL's codes for suspended, part suspended and severe delays. */
const STOPPED_CODES = new Set([2, 3, 6]);

const capitalise = (text: string) => text[0]!.toUpperCase() + text.slice(1);

function Backup({
  view,
  loss: { without, time, change, backup },
  pin,
  headingTag: Heading,
}: {
  readonly view: AreaDetailsView;
  readonly loss: Loss;
  readonly pin: ResolvedPin;
  readonly headingTag: "h5" | "h6";
}) {
  return (
    <section className="backup">
      <Heading className="backup__title">
        <span>{capitalise(without)}</span>
        <span className="sr-only">: </span>
        <strong>{[time, change].filter(Boolean).join(", ")}</strong>
      </Heading>
      {backup && backup.mins !== null && (
        <Steps
          journey={{ accessMode: "walk", ...backup, pin } as Journey}
          homebound={isHomebound(view.trip)}
          lineStatuses={view.lineStatuses}
          isBackup
        />
      )}
    </section>
  );
}

/** Return the area's rides, or none in the demo, which has no timetable. */
const getLegs = ({ details, engineSource }: AreaDetailsView) =>
  engineSource === "demo" ? [] : [...details.legs, ...(details.pinBLegs ?? [])];

/** Point to the other ways while a line on the journey is in trouble. */
export function StoppedLine({ view }: { readonly view: AreaDetailsView }) {
  if (view.backups === null) return null;
  const stopped = new Set(
    getLegs(view).flatMap((leg) => {
      const status = findDisruption(leg, view.lineStatuses);
      return status && STOPPED_CODES.has(status.severityCode)
        ? `${nameService(leg.routeName)}: ${status.statusDescription.toLowerCase()} now`
        : [];
    }),
  );
  if (stopped.size === 0) return null;
  return (
    <p className="normal-route">
      {`${[...stopped].join(". ")}. See '${TITLE}' below.`}
    </p>
  );
}

export function getBackupsSection(view: AreaDetailsView): Section | null {
  const { details, engineSource, trip, pinA, pinB, backups } = view;
  if (engineSource === "demo") return null;
  const key = "backups";
  if (details.loading) return loadingSection(key, TITLE);
  const say = (line: string, more = `${line}.`): Section => ({
    ...{ key, title: TITLE, line },
    content: <p className="inspector-disclosure__text">{more}</p>,
  });
  // The unlettered figures are for the longer commute, or the missing one.
  if (!getLegs(view).some(({ mode }) => mode)) {
    return say(details.walkMins === undefined ? NO_ROUTE : NO_RIDES);
  }
  if (backups === undefined) return loadingSection(key, TITLE);
  if (backups === null) {
    const failed = "Couldn't look for other ways";
    return say(failed, `${failed}. Reload the page to try again.`);
  }
  const { workplaces, edgeMins } = backups;
  const homebound = isHomebound(trip);
  const losses = workplaces.map((workplace) =>
    listLosses(workplace, edgeMins, trip, getTripMins(view)),
  );
  const worst = findWorst(losses);
  const edge = `The map's timetable ${homebound ? "ends" : "starts"} at ${formatClockMins(edgeMins)}, so a quicker way may be missing.`;
  return {
    key,
    title: TITLE,
    line: !worst
      ? "Another way takes about as long"
      : worst.backup!.mins === null
        ? `${worst.workplace}${worst.time} ${worst.without}`
        : `${worst.workplace}${capitalise(worst.without)}: ${[worst.time.toLowerCase(), worst.change].filter(Boolean).join(", ")}`,
    value: "Scheduled",
    content: (
      <>
        <p className="inspector-disclosure__text">
          {"Times go by the timetable. Other lines get busier when one stops, and a track fault can stop more than one company."}
          {losses.flat().some(({ isDoubtful }) => isDoubtful) && ` ${edge}`}
        </p>
        {losses.map((list, index) => {
          const pin = index === 0 ? pinA : pinB!;
          return (
            <section key={index} className="inspector-section">
              {pinB && (
                <h5 className="inspector-section__title">
                  {`Workplace ${"AB"[index]}: ${pin.label}`}
                </h5>
              )}
              {list.length === 0 && (
                <p className="inspector-disclosure__text">
                  {`${workplaces[index]!.main.mins === null ? NO_ROUTE : NO_RIDES}.`}
                </p>
              )}
              {list.map((loss) => (
                <Backup
                  key={loss.without}
                  view={view}
                  loss={loss}
                  pin={pin}
                  headingTag={pinB ? "h6" : "h5"}
                />
              ))}
            </section>
          );
        })}
      </>
    ),
  };
}
