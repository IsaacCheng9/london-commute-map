/** The Neighbourhood group: what is near an area, around its crime figures. */
import { Fragment } from "react";
import type { AreaDetailsView } from "../../app/areaDetails";
import type {
  NearestPlaces,
  NeighbourhoodSummary,
  PlaceKey,
  SchoolKey,
  SchoolWalks,
} from "../../worker/types";
import { Explain } from "../explain";
import { AIR_UNIT, airReading, notes, rateAir } from "../figureInfo";
import {
  formatMedianSpeed,
  getAmenitiesNote,
  getBroadbandNote,
  listBroadband,
  listShops,
  roundCount,
  type NearbyWalk,
} from "../nearby";
import {
  floodNote,
  floodReading,
  noiseNote,
  noiseReading,
} from "../noiseFlood";
import { PlaceFigure, formatQuickest } from "../placeFigure";
import { SchoolOptions, describeSchool } from "../schoolOptions";
import { getCrimeSection } from "./crime";
import { loadingSection, type Section } from "./fold";
import type { AreaActions } from "./panel";
import { getPeopleSection } from "./people";

const SEPARATOR = " \u00b7 ";

/** The time to a place, which names its place once that is known. */
interface Walk {
  readonly place: PlaceKey;
  readonly text: string;
  /** The nearest schools of each kind, for the school's own figure. */
  readonly schoolWalks?: SchoolWalks;
}

/** To add a row to the list, add one of these. */
interface AreaRow {
  readonly key: string;
  readonly label: string;
  /** Explain the row. Most rows share the note in the group's heading. */
  readonly note: string;
  readonly value: string | readonly Walk[];
}

const join = (...parts: readonly (string | false | null)[]): string =>
  parts.filter(Boolean).join(SEPARATOR);

function getAmenities(area: NeighbourhoodSummary, drives: boolean): AreaRow {
  const walks: readonly NearbyWalk[] = [
    ["park", "Park", area.parkWalkMins],
    ...listShops(area),
    ["gym", "Gym", area.gymWalkMins],
  ];
  return {
    key: "amenities",
    label: "Amenities",
    note: getAmenitiesNote(area, drives),
    value: walks.flatMap(([place, label, mins]) =>
      mins === undefined
        ? []
        : [{ place, text: `${label} ${formatQuickest(mins, drives)}` }],
    ),
  };
}

function getGreenSpace({ greenSpacePct: pct }: NeighbourhoodSummary): AreaRow {
  return {
    key: "green",
    label: "Green Space",
    note: notes.green,
    value: pct === null ? "Unavailable" : `${pct}% of nearby land`,
  };
}

function getGoingOut({ goingOut }: NeighbourhoodSummary): AreaRow {
  const count = (places: number, name: string) =>
    `${roundCount(places)} ${name}${places === 1 ? "" : "s"}`;
  const { pubs = 0, restaurants = 0, cafes = 0 } = goingOut ?? {};
  const counts = join(
    count(pubs, "pub"),
    count(restaurants, "restaurant"),
    count(cafes, "caf\u00e9"),
  );
  const isEmpty = pubs + restaurants + cafes === 0;
  return {
    key: "going-out",
    label: "15-Minute Walk",
    note: notes.goingOut,
    value: !goingOut ? "" : isEmpty ? "No pubs, restaurants or caf\u00e9s" : counts,
  };
}

function getServices(
  { schoolWalks, gpWalkMins, hospitalWalkMins }: NeighbourhoodSummary,
  schoolKey: SchoolKey,
  drives: boolean,
): AreaRow {
  const school = describeSchool(schoolWalks, schoolKey, drives);
  const health = [
    ["gp", "GP", gpWalkMins],
    ["hospital", "Hospital", hospitalWalkMins],
  ] as const;
  const healthWalks = health.flatMap(([place, label, mins]) =>
    mins === undefined
      ? []
      : [{ place, text: `${label} ${formatQuickest(mins, drives)}` }],
  );
  const [label, note] = !school
    ? ["Health", notes.health]
    : healthWalks.length > 0
      ? ["Schools & Health", notes.services]
      : ["Schools", notes.school];
  return {
    key: "schools-health",
    label,
    note: drives ? note + notes.driving : note,
    value: [
      ...(school
        ? [
            {
              place: school.key,
              text: `${school.label} ${school.value}`,
              schoolWalks,
            },
          ]
        : []),
      ...healthWalks,
    ],
  };
}

function getBroadband(area: NeighbourhoodSummary): AreaRow {
  return {
    key: "broadband",
    label: "Broadband",
    note: getBroadbandNote(area),
    value: join(
      ...listBroadband(area).map((share) => share.join(" ")),
      formatMedianSpeed(area),
    ),
  };
}

function getAir({ no2Ugm3, pm25Ugm3 }: NeighbourhoodSummary): AreaRow {
  const no2 = rateAir("no2", no2Ugm3);
  const pm25 = rateAir("pm25", pm25Ugm3);
  return {
    key: "air",
    label: "Air Quality",
    note: notes.air,
    // Say a rating that they share only once.
    value:
      no2 && no2.rating === pm25?.rating
        ? `${no2.rating}: NO\u2082 ${no2.amount} \u00b7 PM2.5 ${pm25.amount} ${AIR_UNIT}`
        : join(
            no2 && `NO\u2082 ${airReading("no2", no2Ugm3)}`,
            pm25 && `PM2.5 ${airReading("pm25", pm25Ugm3)}`,
          ),
  };
}

function getNoise({ noiseDb }: NeighbourhoodSummary): AreaRow {
  const noise = noiseReading(noiseDb);
  return {
    key: "noise",
    label: "Road & Rail Noise",
    note: noiseNote,
    value: noise
      ? `${noise.band} (${noise.text}) \u00b7 excludes aircraft`
      : "Unavailable",
  };
}

function getFlood({ floodPct }: NeighbourhoodSummary): AreaRow {
  const flood = floodReading(floodPct);
  return {
    key: "flood",
    label: "Flood Risk",
    note: floodNote,
    value: flood ? `${flood.band} (${flood.text})` : "Unavailable",
  };
}

/** List the rows that have a figure. */
function listRows(
  area: NeighbourhoodSummary,
  schoolKey: SchoolKey,
  drives: boolean,
): AreaRow[] {
  return [
    getAmenities(area, drives),
    // Older data files leave some out. Say so when only this area is unknown.
    ...(area.greenSpacePct === undefined ? [] : [getGreenSpace(area)]),
    getGoingOut(area),
    getServices(area, schoolKey, drives),
    getBroadband(area),
    getAir(area),
    ...(area.noiseDb === undefined ? [] : [getNoise(area)]),
    ...(area.floodPct === undefined ? [] : [getFlood(area)]),
  ].filter(({ value }) => value.length > 0);
}

const readRow = ({ value }: AreaRow): string =>
  typeof value === "string"
    ? value
    : value.map(({ text }) => text).join(SEPARATOR);

function Walks({
  walks,
  places,
  drives,
  schoolKey,
  onSchoolChange,
}: {
  readonly walks: readonly Walk[];
  readonly places: NearestPlaces | undefined;
  readonly drives: boolean;
  readonly schoolKey: SchoolKey;
  readonly onSchoolChange: AreaActions["onSchoolChange"];
}) {
  return walks.map(({ place, text, schoolWalks }, index) => {
    const figure = (
      <PlaceFigure id={place} text={text} places={places} drives={drives} />
    );
    return (
      // Another kind of school takes the place of the last one, so keep the
      // same elements for it.
      <Fragment key={schoolWalks ? "school" : place}>
        {index > 0 && SEPARATOR}
        {schoolWalks ? (
          <>
            <span className="school-figure">{figure}</span>
            <SchoolOptions
              walks={schoolWalks}
              schoolKey={schoolKey}
              onChange={onSchoolChange}
            />
          </>
        ) : (
          figure
        )}
      </Fragment>
    );
  });
}

export function getNeighbourhoodSection(
  view: AreaDetailsView,
  { onSchoolChange }: AreaActions,
): Section | null {
  const { details, schoolKey, engineSource, places, drives } = view;
  const key = "neighbourhood";
  const title = "Neighbourhood";
  const crime = getCrimeSection(view);
  const people = getPeopleSection(view);
  const sections = [crime, people];
  if (details.loading) return loadingSection(key, title, { sections });
  const crimeLine =
    crime && `Crime ${crime.line![0]!.toLowerCase()}${crime.line!.slice(1)}`;
  const area = details.neighbourhood;
  const rows = area ? listRows(area, schoolKey, drives) : [];
  if (rows.length === 0) {
    const line = crimeLine || people?.line;
    return line === undefined ? null : { key, title, line, sections };
  }
  // Explain school ratings beside them, and the other rows together.
  const others = rows.filter((row) => row.key !== "schools-health");
  return {
    key,
    title,
    line: join(others[0] ? readRow(others[0]) : rows[0]!.label, crimeLine),
    value: engineSource === "demo" ? "Illustrative" : "",
    note: others.map(({ note }) => note).join("\n\n"),
    content: (
      <section className="inspector-section inspector-neighbourhood">
        <dl className="neighbourhood-list">
          {rows.map(({ key: row, label, note, value }) => (
            <div
              key={row}
              className="neighbourhood-row"
              data-neighbourhood-row={row}
            >
              <dt className="neighbourhood-row__label">
                {label}
                {row === "schools-health" && <Explain name={label} note={note} />}
              </dt>
              <dd className="neighbourhood-row__value">
                {typeof value === "string" ? (
                  value
                ) : (
                  <Walks
                    walks={value}
                    places={places}
                    drives={drives}
                    schoolKey={schoolKey}
                    onSchoolChange={onSchoolChange}
                  />
                )}
              </dd>
            </div>
          ))}
        </dl>
      </section>
    ),
    sections,
  };
}
