/** The Neighbourhood group: what is near an area, and its crime figures. */
import { Fragment } from "react";
import type { AreaDetailsView } from "../../app/areaDetails";
import type {
  NearestPlaces,
  NeighbourhoodSummary,
  PlaceKey,
  SchoolKey,
  SchoolWalks,
} from "../../worker/types";
import { formatCrimePeriod, formatCrimeRank } from "../crime";
import { Explain } from "../explain";
import { airReading, notes } from "../figureInfo";
import {
  floodNote,
  floodReading,
  noiseNote,
  noiseReading,
} from "../noiseFlood";
import { PlaceFigure, formatPlaceMins } from "../placeFigure";
import { SchoolOptions, describeSchool } from "../schoolOptions";
import { loadingSection, type Section } from "./fold";
import type { AreaActions } from "./panel";

const SEPARATOR = " \u00b7 ";

/** A walking time, which names its place once that is known. */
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

function getAmenities(area: NeighbourhoodSummary): AreaRow {
  const walks = [
    ["park", "Park", area.parkWalkMins],
    ["shop", "Shop", area.supermarketWalkMins],
    ["gym", "Gym", area.gymWalkMins],
  ] as const;
  return {
    key: "amenities",
    label: "Amenities",
    note: notes.amenities,
    value: walks.flatMap(([place, label, mins = -1]) =>
      Number.isFinite(mins) && mins >= 0
        ? [{ place, text: `${label} ${formatPlaceMins(mins)}` }]
        : [],
    ),
  };
}

function getServices(
  { schoolWalks, gpWalkMins, hospitalWalkMins }: NeighbourhoodSummary,
  schoolKey: SchoolKey,
): AreaRow {
  const school = describeSchool(schoolWalks, schoolKey);
  const health = [
    ["gp", "GP", gpWalkMins],
    ["hospital", "Hospital", hospitalWalkMins],
  ] as const;
  const healthWalks = health.flatMap(([place, label, mins]) =>
    mins === undefined
      ? []
      : [{ place, text: `${label} ${formatPlaceMins(mins)}` }],
  );
  const [label, note] = !school
    ? ["Health", notes.health]
    : healthWalks.length > 0
      ? ["Schools & Health", notes.services]
      : ["Schools", notes.school];
  return {
    key: "schools-health",
    label,
    note,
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

function getBroadband({
  gigabitPct = -1,
  medianDownloadMbps = 0,
}: NeighbourhoodSummary): AreaRow {
  const hasSpeed = Number.isFinite(medianDownloadMbps) && medianDownloadMbps > 0;
  return {
    key: "broadband",
    label: "Broadband",
    note: notes.broadband + (hasSpeed ? notes.speed : ""),
    value: join(
      gigabitPct >= 0 && gigabitPct <= 100 && `Gigabit ${gigabitPct}%`,
      hasSpeed && `${medianDownloadMbps.toLocaleString("en-GB")} Mbps median`,
    ),
  };
}

function getAir({ no2Ugm3, pm25Ugm3 }: NeighbourhoodSummary): AreaRow {
  const no2 = airReading("no2", no2Ugm3);
  const pm25 = airReading("pm25", pm25Ugm3);
  return {
    key: "air",
    label: "Air Quality",
    note: notes.air,
    value: join(no2 && `NO\u2082 ${no2}`, pm25 && `PM2.5 ${pm25}`),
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
function listRows(area: NeighbourhoodSummary, schoolKey: SchoolKey): AreaRow[] {
  return [
    getAmenities(area),
    getServices(area, schoolKey),
    getBroadband(area),
    getAir(area),
    // Older data files leave these out. Say so when only this area is unknown.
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
  schoolKey,
  onSchoolChange,
}: {
  readonly walks: readonly Walk[];
  readonly places: NearestPlaces | undefined;
  readonly schoolKey: SchoolKey;
  readonly onSchoolChange: AreaActions["onSchoolChange"];
}) {
  return walks.map(({ place, text, schoolWalks }, index) => {
    const figure = <PlaceFigure id={place} text={text} places={places} />;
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

function getCrimeSection({
  details,
  engineSource,
}: AreaDetailsView): Section | null {
  const key = "crime";
  const title = "Crime";
  const startsOpen = true;
  if (details.loading) return loadingSection(key, title, { startsOpen });
  const { crime } = details;
  if (!crime) return null;
  const period = formatCrimePeriod(crime, engineSource === "demo");
  const rate = `${crime.residentialRatePer1k.toFixed(1)} per 1,000 residents`;
  const { percentileRank } = crime;
  const rank =
    percentileRank >= 1 && percentileRank <= 100
      ? formatCrimeRank(percentileRank)
      : "";
  const breakdown = [
    `Violence ${crime.violenceRatePer1k.toFixed(1)}`,
    `Antisocial behaviour & public order ${crime.asbOrderRatePer1k.toFixed(1)}`,
    `Burglary & robbery ${crime.burglaryRobberyRatePer1k.toFixed(1)}`,
    `Vehicle ${crime.vehicleRatePer1k.toFixed(1)}`,
  ].join(SEPARATOR);
  return {
    key,
    title,
    startsOpen,
    line: `${rank || rate}${crime.highFootfall ? " \u00b7 Busy area" : ""}`,
    note: notes.crime,
    content: (
      <section className="inspector-section inspector-crime">
        <div className="inspector-crime__head">
          {period && <span className="inspector-crime__period">{period}</span>}
        </div>
        <div className="inspector-crime__headline">
          <strong className="inspector-crime__rate">{rate}</strong>
          {rank && <span className="inspector-crime__pct">{rank}</span>}
        </div>
        <p className="inspector-crime__breakdown">{breakdown}</p>
        {crime.totalRatePer1k > crime.residentialRatePer1k && (
          <p className="inspector-crime__total">
            {`All crime, including theft: ${crime.totalRatePer1k.toFixed(1)} per 1,000`}
          </p>
        )}
        {crime.highFootfall && (
          <p className="inspector-crime__caveat">
            Busy area: visitors can make this rate look higher
          </p>
        )}
      </section>
    ),
  };
}

export function getNeighbourhoodSection(
  view: AreaDetailsView,
  { onSchoolChange }: AreaActions,
): Section | null {
  const { details, schoolKey, engineSource, places } = view;
  const key = "neighbourhood";
  const title = "Neighbourhood";
  const crime = getCrimeSection(view);
  const sections = [crime];
  if (details.loading) return loadingSection(key, title, { sections });
  const crimeLine =
    crime && `Crime ${crime.line![0]!.toLowerCase()}${crime.line!.slice(1)}`;
  const area = details.neighbourhood;
  const rows = area ? listRows(area, schoolKey) : [];
  if (rows.length === 0) {
    return crimeLine ? { key, title, line: crimeLine, sections } : null;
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
